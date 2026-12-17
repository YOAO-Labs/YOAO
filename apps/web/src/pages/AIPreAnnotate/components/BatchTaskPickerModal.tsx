import { useEffect, useId, useMemo, useState } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";

import { tasksApi } from "@/api/tasks";
import type { TaskResponse } from "@/types";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { Modal } from "@/components/ui/Modal";
import { SelectionCheckbox } from "@/components/ui/SelectionBar";

export type TaskPickerTarget =
  | {
      readonly kind: "batch";
      readonly batchId: string;
      readonly batchName: string;
      readonly batchDisplayId: string;
    }
  | {
      readonly kind: "unbatched";
    };

type TaskFilterTab = "all" | "pending" | "unpredicted" | "predicted";

const STATUS_META: Record<
  string,
  { label: string; variant: "default" | "accent" | "warning" | "success" | "danger" }
> = {
  pending: { label: "待处理", variant: "accent" },
  in_progress: { label: "标注中", variant: "warning" },
  review: { label: "待质检", variant: "warning" },
  completed: { label: "已完成", variant: "success" },
  rejected: { label: "已驳回", variant: "danger" },
  skipped: { label: "已跳过", variant: "default" },
};

const STRIDE_PRESETS = [2, 5, 10] as const;

interface BatchTaskPickerModalProps {
  open: boolean;
  onClose: () => void;
  projectId: string;
  target: TaskPickerTarget | null;
  sceneMode?: boolean;
  initialSelectedIds: ReadonlySet<string>;
  isWholeBatchSelected?: boolean;
  onApplyTasks: (taskIds: Set<string>) => void;
  onSelectWholeBatch?: () => void;
}

export function BatchTaskPickerModal({
  open,
  onClose,
  projectId,
  target,
  sceneMode = false,
  initialSelectedIds,
  isWholeBatchSelected = false,
  onApplyTasks,
  onSelectWholeBatch,
}: BatchTaskPickerModalProps) {
  const searchInputId = useId();
  const [keyword, setKeyword] = useState("");
  const [filterTab, setFilterTab] = useState<TaskFilterTab>("all");
  const [draftIds, setDraftIds] = useState<Set<string>>(new Set());
  const [userTouchedSelection, setUserTouchedSelection] = useState(false);

  const targetKey =
    target == null ? "closed" : target.kind === "batch" ? `batch:${target.batchId}` : "unbatched";

  const tasksQ = useInfiniteQuery({
    queryKey: ["preannotate-scope-tasks", projectId, targetKey],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) =>
      tasksApi.listByProject(
        projectId,
        {
          ...(target?.kind === "batch"
            ? { batch_id: target.batchId }
            : { unbatched: true, status: "pending" }),
          limit: 200,
          cursor: pageParam ?? undefined,
          include_total: true,
        },
        { signal },
      ),
    getNextPageParam: (lastPage) =>
      lastPage.has_more ? (lastPage.next_cursor ?? undefined) : undefined,
    enabled: open && !!projectId && target != null,
    staleTime: 15_000,
  });

  const allLoadedTasks = useMemo<TaskResponse[]>(() => {
    const seen = new Set<string>();
    const out: TaskResponse[] = [];
    for (const page of tasksQ.data?.pages ?? []) {
      for (const item of page.items) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        out.push(item);
      }
    }
    return out;
  }, [tasksQ.data?.pages]);

  const totalInScope = tasksQ.data?.pages[0]?.total ?? allLoadedTasks.length;

  useEffect(() => {
    if (!open || !target) return;
    setKeyword("");
    setFilterTab("all");
    setDraftIds(new Set(initialSelectedIds));
    setUserTouchedSelection(false);
  }, [open, targetKey, target, initialSelectedIds]);

  useEffect(() => {
    if (!open || !isWholeBatchSelected || userTouchedSelection) return;
    if (initialSelectedIds.size > 0 || allLoadedTasks.length === 0) return;
    const pendingIds = allLoadedTasks.filter((t) => t.status === "pending").map((t) => t.id);
    setDraftIds(new Set(pendingIds));
  }, [open, isWholeBatchSelected, userTouchedSelection, initialSelectedIds.size, allLoadedTasks]);

  const pendingLoadedTasks = useMemo(
    () => allLoadedTasks.filter((t) => t.status === "pending"),
    [allLoadedTasks],
  );

  const filteredTasks = useMemo(() => {
    const q = keyword.trim().toLowerCase();
    return allLoadedTasks.filter((t) => {
      if (filterTab === "pending" && t.status !== "pending") return false;
      if (filterTab === "unpredicted" && (t.status !== "pending" || t.total_predictions > 0)) {
        return false;
      }
      if (filterTab === "predicted" && t.total_predictions === 0) return false;
      if (!q) return true;
      return (
        t.file_name.toLowerCase().includes(q) ||
        t.display_id.toLowerCase().includes(q) ||
        t.tags.some((tag) => tag.toLowerCase().includes(q))
      );
    });
  }, [allLoadedTasks, filterTab, keyword]);

  const selectableVisible = useMemo(
    () => filteredTasks.filter((t) => t.status === "pending"),
    [filteredTasks],
  );

  const allVisibleSelected =
    selectableVisible.length > 0 && selectableVisible.every((t) => draftIds.has(t.id));
  const someVisibleSelected = selectableVisible.some((t) => draftIds.has(t.id));

  const toggleOne = (task: TaskResponse) => {
    if (task.status !== "pending") return;
    setUserTouchedSelection(true);
    setDraftIds((prev) => {
      const next = new Set(prev);
      if (next.has(task.id)) next.delete(task.id);
      else next.add(task.id);
      return next;
    });
  };

  const toggleAllVisible = () => {
    setUserTouchedSelection(true);
    setDraftIds((prev) => {
      const next = new Set(prev);
      if (allVisibleSelected) {
        for (const t of selectableVisible) next.delete(t.id);
      } else {
        for (const t of selectableVisible) next.add(t.id);
      }
      return next;
    });
  };

  const selectUnpredictedOnly = () => {
    setUserTouchedSelection(true);
    const next = new Set<string>();
    for (const t of pendingLoadedTasks) {
      if (t.total_predictions === 0) next.add(t.id);
    }
    setDraftIds(next);
  };

  const applyStrideSample = (stride: number) => {
    setUserTouchedSelection(true);
    const ordered = [...selectableVisible].sort(
      (a, b) => (a.sequence_order ?? 0) - (b.sequence_order ?? 0),
    );
    const next = new Set<string>();
    ordered.forEach((t, idx) => {
      if (idx % stride === 0) next.add(t.id);
    });
    setDraftIds(next);
  };

  const chunkCount = draftIds.size > 0 ? Math.ceil(draftIds.size / 200) : 0;

  const modalTitle =
    target?.kind === "batch" ? (
      <span className="flex flex-wrap items-center gap-2 text-heading font-semibold">
        <span>挑选批次内任务</span>
        <span className="text-sm font-normal text-muted-foreground">
          {target.batchName} (<span className="font-mono">{target.batchDisplayId}</span>)
        </span>
      </span>
    ) : (
      <span className="text-heading font-semibold">挑选未归批待处理任务</span>
    );

  return (
    <Modal
      open={open}
      onClose={onClose}
      width={820}
      title={modalTitle}
      footer={
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground tabular-nums">
            <span>
              已选 <strong className="font-semibold text-foreground">{draftIds.size}</strong> /{" "}
              {pendingLoadedTasks.length} 可预标题
            </span>
            {chunkCount > 1 && (
              <span>（超过单次 200 题上限，提交时将自动拆分为 {chunkCount} 个子请求）</span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {target?.kind === "batch" && onSelectWholeBatch && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => {
                  onSelectWholeBatch();
                  onClose();
                }}
              >
                切换为整批全跑
              </Button>
            )}
            <Button type="button" size="sm" variant="default" onClick={onClose}>
              取消
            </Button>
            <Button
              type="button"
              size="sm"
              variant="primary"
              onClick={() => {
                if (
                  target?.kind === "batch" &&
                  isWholeBatchSelected &&
                  !userTouchedSelection &&
                  onSelectWholeBatch
                ) {
                  onSelectWholeBatch();
                } else {
                  onApplyTasks(new Set(draftIds));
                }
                onClose();
              }}
            >
              确认选择（
              {target?.kind === "batch" && isWholeBatchSelected && !userTouchedSelection
                ? "整批"
                : `${draftIds.size} 题`}
              ）
            </Button>
          </div>
        </div>
      }
    >
      <div className="flex flex-col gap-3">
        <p className="text-xs text-muted-foreground">
          仅「待处理」且未锁定的任务支持入队批量预标；已在标注中、待质检或已完成的任务受保护不可勾选。
        </p>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-52 flex-1 items-center gap-2">
            <label htmlFor={searchInputId} className="sr-only">
              搜索任务文件名或编号
            </label>
            <input
              id={searchInputId}
              type="search"
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              placeholder="搜索文件名、任务编号或标签…"
              className="h-(--sc-ctrl-h-sm) w-full rounded-md border border-input bg-background px-(--sc-ctrl-px-sm) text-sm leading-none text-foreground placeholder:text-muted-foreground"
            />
          </div>

          <SegmentedControl
            aria-label="任务状态与预标筛选"
            value={filterTab}
            onValueChange={(v) => setFilterTab((v as TaskFilterTab) || "all")}
          >
            <SegmentedControlItem value="all" className="h-(--sc-ctrl-h-sm)">
              全部 ({allLoadedTasks.length})
            </SegmentedControlItem>
            <SegmentedControlItem value="pending" className="h-(--sc-ctrl-h-sm)">
              可预标 ({pendingLoadedTasks.length})
            </SegmentedControlItem>
            <SegmentedControlItem value="unpredicted" className="h-(--sc-ctrl-h-sm)">
              未预标 ({pendingLoadedTasks.filter((t) => t.total_predictions === 0).length})
            </SegmentedControlItem>
            <SegmentedControlItem value="predicted" className="h-(--sc-ctrl-h-sm)">
              已有预测 ({allLoadedTasks.filter((t) => t.total_predictions > 0).length})
            </SegmentedControlItem>
          </SegmentedControl>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-y border-border py-2">
          <div className="flex flex-wrap items-center gap-3">
            <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-foreground">
              <SelectionCheckbox
                checked={allVisibleSelected}
                indeterminate={someVisibleSelected && !allVisibleSelected}
                disabled={selectableVisible.length === 0}
                onChange={toggleAllVisible}
                aria-label="全选当前筛选下的可预标任务"
              />
              <span className="tabular-nums">全选当前可预标题 ({selectableVisible.length})</span>
            </label>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={pendingLoadedTasks.length === 0}
              onClick={selectUnpredictedOnly}
            >
              仅选未预标题
            </Button>
            {draftIds.size > 0 && (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => {
                  setUserTouchedSelection(true);
                  setDraftIds(new Set());
                }}
              >
                清空已选
              </Button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            <span>{sceneMode ? "连续帧抽样" : "间隔抽样"}</span>
            {STRIDE_PRESETS.map((stride) => (
              <Button
                key={stride}
                type="button"
                size="xs"
                variant="ghost"
                disabled={selectableVisible.length === 0}
                onClick={() => applyStrideSample(stride)}
              >
                每 {stride} 选 1
              </Button>
            ))}
          </div>
        </div>

        {tasksQ.isLoading ? (
          <div className="py-6 text-center text-sm text-muted-foreground" role="status">
            正在加载任务列表…
          </div>
        ) : tasksQ.isError ? (
          <div className="py-6 text-center text-sm text-status-danger" role="alert">
            读取任务列表失败：{(tasksQ.error as Error)?.message ?? "请稍后重试"}
          </div>
        ) : filteredTasks.length === 0 ? (
          <div className="py-6 text-center text-sm text-muted-foreground">
            当前筛选条件下暂无匹配任务。
          </div>
        ) : (
          <div className="max-h-96 overflow-y-auto overscroll-contain rounded-md border border-border">
            <table className="w-full border-collapse text-left text-sm">
              <thead className="sticky top-0 z-local-1 border-b border-border bg-muted/80 text-xs text-muted-foreground backdrop-blur-xs">
                <tr>
                  <th className="w-14 whitespace-nowrap px-(--sc-pad-box-x) py-2 font-medium">
                    选择
                  </th>
                  <th className="w-24 whitespace-nowrap px-(--sc-pad-box-x) py-2 font-medium">
                    任务编号
                  </th>
                  <th className="px-(--sc-pad-box-x) py-2 font-medium">文件名</th>
                  {sceneMode && <th className="w-20 px-(--sc-pad-box-x) py-2 font-medium">帧序</th>}
                  <th className="w-24 px-(--sc-pad-box-x) py-2 font-medium">状态</th>
                  <th className="w-28 px-(--sc-pad-box-x) py-2 text-right font-medium">
                    预测 / 人工
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {filteredTasks.map((task) => {
                  const eligible = task.status === "pending";
                  const checked = draftIds.has(task.id);
                  const statusMeta = STATUS_META[task.status] ?? {
                    label: task.status,
                    variant: "default" as const,
                  };
                  return (
                    <tr
                      key={task.id}
                      onClick={() => toggleOne(task)}
                      className={
                        eligible
                          ? checked
                            ? "cursor-pointer bg-accent/50"
                            : "cursor-pointer hover:bg-muted/40"
                          : "bg-muted/20 text-muted-foreground"
                      }
                    >
                      <td className="px-(--sc-pad-box-x) py-2" onClick={(e) => e.stopPropagation()}>
                        <SelectionCheckbox
                          checked={checked}
                          disabled={!eligible}
                          onChange={() => toggleOne(task)}
                          aria-label={`选择任务 ${task.display_id} ${task.file_name}`}
                        />
                      </td>
                      <td className="px-(--sc-pad-box-x) py-2 font-mono text-xs">
                        {task.display_id}
                      </td>
                      <td
                        className="max-w-72 truncate px-(--sc-pad-box-x) py-2"
                        title={task.file_name}
                      >
                        <span>{task.file_name}</span>
                        {task.video_metadata?.frame_count != null && (
                          <span className="ml-2 text-xs text-muted-foreground tabular-nums">
                            {task.video_metadata.frame_count} 帧
                          </span>
                        )}
                      </td>
                      {sceneMode && (
                        <td className="px-(--sc-pad-box-x) py-2 text-xs text-muted-foreground tabular-nums">
                          {task.sequence_order != null ? `#${task.sequence_order}` : "—"}
                        </td>
                      )}
                      <td className="px-(--sc-pad-box-x) py-2">
                        <Badge variant={statusMeta.variant}>{statusMeta.label}</Badge>
                      </td>
                      <td className="px-(--sc-pad-box-x) py-2 text-right text-xs tabular-nums">
                        <span
                          className={
                            task.total_predictions > 0
                              ? "font-medium text-foreground"
                              : "text-muted-foreground"
                          }
                        >
                          {task.total_predictions} 预测
                        </span>
                        <span className="text-muted-foreground">
                          {" "}
                          / {task.total_annotations} 标注
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {tasksQ.hasNextPage && (
          <div className="flex items-center justify-between gap-2 pt-1 text-xs text-muted-foreground tabular-nums">
            <span>
              已加载 {allLoadedTasks.length} / {totalInScope} 题
            </span>
            <Button
              type="button"
              size="xs"
              variant="default"
              disabled={tasksQ.isFetchingNextPage}
              onClick={() => void tasksQ.fetchNextPage()}
            >
              <Icon name="refresh" size={12} />
              {tasksQ.isFetchingNextPage ? "加载更多中…" : "继续加载后续任务"}
            </Button>
          </div>
        )}
      </div>
    </Modal>
  );
}
