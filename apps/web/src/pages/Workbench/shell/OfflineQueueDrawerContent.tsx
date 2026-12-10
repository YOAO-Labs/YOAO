import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { FilterGroup } from "@/components/filters/FilterControls";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Drawer,
  DrawerBackdrop,
  DrawerClose,
  DrawerContent,
  DrawerTitle,
} from "@ui-sdk/react/drawer";
import { confirmDialog } from "@/components/ui/decisionDialog";
import { Icon } from "@/components/ui/Icon";
import { useToastStore } from "@/components/ui/Toast";
import {
  type OfflineOp,
  getAll,
  removeDurablyById,
  drain,
  subscribe,
  type DrainOptions,
  type OfflineQueueScope,
} from "../state/offlineQueue";

export interface OfflineQueueDrawerProps {
  open: boolean;
  onClose: () => void;
  currentTaskId?: string;
  queueScope?: OfflineQueueScope;
  syncError?: string | null;
  onRetrySyncError?: () => Promise<boolean> | void;
  onClearSyncError?: () => void;
  onFlushOne: (op: OfflineOp) => Promise<void>;
  onFlushAll: () => Promise<void>;
  classifyError?: DrainOptions["classifyError"];
}

function formatTs(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

const KIND_LABEL: Record<OfflineOp["kind"], string> = {
  create: "新建标注",
  update: "更新标注",
  delete: "删除标注",
};

function cn(...classes: Array<string | false | null | undefined>): string {
  return classes.filter(Boolean).join(" ");
}

function kindClassName(kind: OfflineOp["kind"]): string {
  if (kind === "create") return "text-status-positive";
  if (kind === "update") return "text-status-caution";
  return "text-status-danger";
}

function retryBadgeClassName(rc: number): string {
  if (rc >= 3) return "bg-status-danger-soft text-status-danger";
  if (rc >= 1) return "bg-status-caution-soft text-status-caution";
  return "bg-muted text-muted-foreground";
}

type TaskFilter = "all" | "current";
type RetryFilter = "all" | "failed";

export default function OfflineQueueDrawerContent({
  open,
  onClose,
  currentTaskId,
  queueScope,
  syncError,
  onRetrySyncError,
  onClearSyncError,
  onFlushOne,
  onFlushAll,
  classifyError,
}: OfflineQueueDrawerProps) {
  const [storedItems, setItems] = useState<OfflineOp[]>([]);
  const items = useMemo(
    () => storedItems.filter((op) => op.userId === queueScope?.userId),
    [storedItems, queueScope?.userId],
  );
  const [busyId, setBusyId] = useState<string | null>(null);
  const [flushAllBusy, setFlushAllBusy] = useState(false);
  const [taskFilter, setTaskFilter] = useState<TaskFilter>("all");
  const [retryFilter, setRetryFilter] = useState<RetryFilter>("all");
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const pushToast = useToastStore((s) => s.push);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const refresh = () => {
      getAll(queueScope).then((q) => {
        if (!cancelled) setItems(q);
      });
    };
    const unsub = subscribe(() => refresh(), queueScope);
    refresh();
    return () => {
      cancelled = true;
      unsub();
    };
  }, [open, queueScope]);

  const filtered = useMemo(() => {
    return items.filter((op) => {
      if (taskFilter === "current" && (!currentTaskId || op.taskId !== currentTaskId)) return false;
      if (retryFilter === "failed" && (op.retry_count ?? 0) < 3) return false;
      return true;
    });
  }, [items, taskFilter, retryFilter, currentTaskId]);

  const grouped = useMemo(() => {
    const order: string[] = [];
    const buckets: Record<string, OfflineOp[]> = {};
    for (const op of filtered) {
      if (!buckets[op.taskId]) {
        buckets[op.taskId] = [];
        order.push(op.taskId);
      }
      buckets[op.taskId].push(op);
    }
    return { order, buckets };
  }, [filtered]);

  const taskCount = grouped.order.length;
  const currentTaskItemCount = useMemo(() => {
    if (!currentTaskId) return 0;
    return items.filter((op) => op.taskId === currentTaskId).length;
  }, [items, currentTaskId]);

  const handleRetry = useCallback(
    async (op: OfflineOp) => {
      setBusyId(op.id);
      try {
        const result = await drain(
          onFlushOne,
          {
            ...queueScope,
            userId: queueScope?.userId ?? "",
            operationId: op.id,
          },
          classifyError ? { classifyError } : undefined,
        );
        if ((result.deferred ?? 0) > 0) {
          pushToast({
            msg: "网络不稳定",
            sub: "授权检查未完成，稍后将自动重试",
            kind: "warning",
          });
          return;
        }
        if (result.failed) throw new Error("该操作仍未同步，请检查连接和任务权限后重试");
        if (!queueScope?.isCurrent?.()) return;
        pushToast({ msg: "已同步该操作", kind: "success" });
      } catch (err) {
        pushToast({ msg: "同步失败", sub: String(err), kind: "error" });
      } finally {
        setBusyId(null);
      }
    },
    [classifyError, onFlushOne, pushToast, queueScope],
  );

  const handleDelete = useCallback(
    async (op: OfflineOp) => {
      setBusyId(op.id);
      try {
        await removeDurablyById(op.id, queueScope);
        if (queueScope?.isCurrent?.()) pushToast({ msg: "已从队列删除", kind: "success" });
      } catch (error) {
        if (queueScope?.isCurrent?.())
          pushToast({ msg: "未能删除离线操作，请重试", sub: String(error), kind: "error" });
      } finally {
        setBusyId(null);
      }
    },
    [pushToast, queueScope],
  );

  const handleClearAll = useCallback(async () => {
    if (items.length === 0) return;
    const confirmedIds = items.map((op) => op.id);
    const confirmed = await confirmDialog({
      tone: "danger",
      title: `丢弃全部 ${confirmedIds.length} 条离线操作？`,
      description: "此操作不可撤销。",
      confirmLabel: "丢弃全部",
    });
    if (!confirmed || !queueScope?.isCurrent?.()) return;
    const results = await Promise.allSettled(
      confirmedIds.map((id) => removeDurablyById(id, queueScope)),
    );
    if (!queueScope.isCurrent?.()) return;
    const failed = results.filter((result) => result.status === "rejected").length;
    if (failed) pushToast({ msg: `${failed} 条离线操作未能删除，请重试`, kind: "error" });
    else pushToast({ msg: "队列已清空", kind: "warning" });
  }, [items, pushToast, queueScope]);

  const handleFlushAll = useCallback(async () => {
    setFlushAllBusy(true);
    try {
      await onFlushAll();
    } finally {
      setFlushAllBusy(false);
    }
  }, [onFlushAll]);

  return (
    <Drawer
      open={open}
      side="right"
      modal="trap-focus"
      onOpenChange={(next, details) => {
        if (next) return;
        if (
          (details.reason === "escape-key" || details.reason === "outside-press") &&
          document.querySelector('[role="alertdialog"]')
        ) {
          details.cancel();
          return;
        }
        onClose();
      }}
    >
      <DrawerBackdrop className="fixed inset-0 z-drawer-backdrop bg-black/25" />
      <DrawerContent
        aria-label="离线队列"
        className="fixed bottom-0 right-0 top-0 z-drawer flex w-[min(420px,100vw)] flex-col border-l border-border bg-card shadow-lg outline-none"
      >
        <header className="flex items-center justify-between border-b border-border px-4 py-3.5">
          <div className="flex items-center gap-2">
            <Icon name="inbox" size={14} />
            <DrawerTitle className="text-md font-semibold text-foreground">离线队列</DrawerTitle>
            <div className="text-xs text-muted-foreground">
              {items.length === 0
                ? "暂无操作"
                : `${items.length} 条 · 跨 ${taskCount} 题${currentTaskId ? ` · 当前题 ${currentTaskItemCount}` : ""}`}
            </div>
          </div>
          <DrawerClose
            aria-label="关闭"
            className="inline-flex cursor-pointer appearance-none items-center rounded-[var(--radius-sm)] border-0 bg-transparent p-1 text-muted-foreground"
          >
            <Icon name="x" size={16} />
          </DrawerClose>
        </header>

        {syncError && (
          <div
            role="alert"
            className="flex flex-col gap-2 border-b border-status-danger/30 bg-status-danger-soft px-4 py-3 text-sm text-status-danger"
          >
            <span>{syncError}</span>
            {(onRetrySyncError || onClearSyncError) && (
              <div className="flex items-center gap-2">
                {onRetrySyncError && (
                  <button
                    type="button"
                    className="cursor-pointer rounded-[var(--radius-sm)] border border-status-danger/40 bg-background px-2.5 py-1 text-sm font-medium text-foreground"
                    onClick={() => void onRetrySyncError()}
                  >
                    重试
                  </button>
                )}
                {onClearSyncError && (
                  <button
                    type="button"
                    className="cursor-pointer rounded-[var(--radius-sm)] border border-border bg-transparent px-2.5 py-1 text-sm font-medium text-muted-foreground"
                    onClick={onClearSyncError}
                  >
                    清除错误
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {items.length > 0 && (
          <FilterGroup
            label="筛选"
            hideLabel
            compact
            className="border-b border-border px-4 py-2 text-sm text-muted-foreground"
          >
            <SegmentedControl
              aria-label="离线操作范围"
              value={taskFilter}
              onValueChange={(next) => {
                if (next !== null) setTaskFilter(next);
              }}
            >
              <SegmentedControlItem value="all">全部任务</SegmentedControlItem>
              <SegmentedControlItem value="current" disabled={!currentTaskId}>
                当前题
              </SegmentedControlItem>
            </SegmentedControl>
            <SegmentedControl
              aria-label="离线操作状态"
              value={retryFilter}
              onValueChange={(next) => {
                if (next !== null) setRetryFilter(next);
              }}
            >
              <SegmentedControlItem value="all">全部状态</SegmentedControlItem>
              <SegmentedControlItem value="failed">失败 ≥ 3</SegmentedControlItem>
            </SegmentedControl>
          </FilterGroup>
        )}

        <ScrollArea className="flex-1 overflow-y-auto px-0 py-2">
          {filtered.length === 0 ? (
            <div className="px-(--sc-pad-empty-x) py-(--sc-pad-empty-y) text-center text-sm text-muted-foreground">
              <Icon name="check" size={18} className="mb-2 text-status-positive" />
              <div>{items.length === 0 ? "暂无离线操作" : "当前筛选无匹配项"}</div>
              <div className="mt-1 text-xs">
                {items.length === 0
                  ? "所有标注操作已同步至服务器。"
                  : "调整上方筛选 chip 查看其他项。"}
              </div>
            </div>
          ) : (
            grouped.order.map((tid) => {
              const opsInTask = grouped.buckets[tid];
              const isCurrent = tid === currentTaskId;
              const isCollapsed = collapsed[tid] ?? !isCurrent;
              return (
                <div key={tid} className="border-b border-border">
                  <button
                    type="button"
                    aria-expanded={!isCollapsed}
                    onClick={() => setCollapsed((c) => ({ ...c, [tid]: !isCollapsed }))}
                    className={cn(
                      "flex min-h-(--sc-ctrl-h-sm) w-full cursor-pointer appearance-none items-center gap-2 border-0 border-b border-border px-(--sc-pad-panel) py-1 text-left text-sm font-semibold text-foreground",
                      isCurrent ? "bg-muted" : "bg-transparent",
                    )}
                  >
                    <Icon name={isCollapsed ? "chevRight" : "chevDown"} size={11} />
                    <span title={tid}>
                      任务 <span className="font-mono">{tid.slice(0, 8)}…</span>
                    </span>
                    {isCurrent && <span className="text-xs text-foreground">当前</span>}
                    <span className="ml-auto text-xs font-normal text-muted-foreground">
                      {opsInTask.length} 条
                    </span>
                  </button>
                  {!isCollapsed &&
                    opsInTask.map((op) => {
                      const isBusy = busyId === op.id;
                      const rc = op.retry_count ?? 0;
                      return (
                        <div
                          key={op.id}
                          className={cn(
                            "flex flex-col gap-1.5 px-4 py-2.5 pl-8",
                            rc >= 3 ? "bg-status-danger-soft" : "bg-transparent",
                            isBusy && "opacity-50",
                          )}
                        >
                          <div className="flex items-center gap-2">
                            <span
                              className={cn(
                                "rounded-[3px] bg-muted px-1.5 py-px text-sm font-semibold",
                                kindClassName(op.kind),
                              )}
                            >
                              {KIND_LABEL[op.kind]}
                            </span>
                            <span className="tabular-nums text-xs text-muted-foreground">
                              {formatTs(op.ts)}
                            </span>
                            {rc > 0 && (
                              <span
                                className={cn(
                                  "rounded-[3px] px-1.5 py-px text-sm font-semibold",
                                  retryBadgeClassName(rc),
                                )}
                                title={`累计同步失败 ${rc} 次`}
                              >
                                失败 ×{rc}
                              </span>
                            )}
                            {op.kind === "create" && op.tmpId && (
                              <span
                                className="font-mono text-xs text-muted-foreground"
                                title={op.tmpId}
                              >
                                {op.tmpId.slice(0, 12)}…
                              </span>
                            )}
                          </div>
                          {op.kind !== "create" && (
                            <div className="text-xs text-muted-foreground">
                              标注 <span className="font-mono">{op.annotationId.slice(0, 8)}…</span>
                            </div>
                          )}
                          <div className="mt-0.5 flex gap-1.5">
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => handleRetry(op)}
                              className="cursor-pointer appearance-none rounded-[var(--radius-sm)] border border-border bg-card px-2.5 py-1 text-sm text-foreground disabled:cursor-wait"
                            >
                              重试
                            </button>
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => handleDelete(op)}
                              className="cursor-pointer appearance-none rounded-[var(--radius-sm)] border border-border bg-transparent px-2.5 py-1 text-sm text-status-danger disabled:cursor-wait"
                            >
                              丢弃
                            </button>
                          </div>
                        </div>
                      );
                    })}
                </div>
              );
            })
          )}
        </ScrollArea>

        <footer className="flex justify-between gap-2 border-t border-border px-4 py-3">
          <button
            type="button"
            disabled={items.length === 0}
            onClick={handleClearAll}
            className="inline-flex h-(--sc-ctrl-h-sm) cursor-pointer appearance-none items-center justify-center rounded-[var(--radius-sm)] border border-border bg-transparent px-(--sc-ctrl-px-sm) py-0 text-sm leading-none text-status-danger disabled:cursor-not-allowed disabled:text-muted-foreground disabled:opacity-50"
          >
            全部丢弃
          </button>
          <button
            type="button"
            disabled={items.length === 0 || flushAllBusy}
            onClick={handleFlushAll}
            className="inline-flex h-(--sc-ctrl-h-sm) cursor-pointer appearance-none items-center justify-center rounded-[var(--radius-sm)] border border-primary bg-primary px-(--sc-ctrl-px-sm) py-0 text-sm leading-none font-semibold text-primary-foreground enabled:hover:bg-primary-hover enabled:active:bg-primary-hover disabled:cursor-not-allowed disabled:opacity-50"
          >
            {flushAllBusy ? "同步中…" : "立即同步全部"}
          </button>
        </footer>
      </DrawerContent>
    </Drawer>
  );
}
