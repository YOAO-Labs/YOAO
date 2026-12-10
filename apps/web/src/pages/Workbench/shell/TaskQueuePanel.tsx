import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { WorkbenchSwitch } from "../components/WorkbenchSwitch";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { DeferredFilterCombobox } from "@/components/filters/DeferredFilterCombobox";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Button } from "@/components/ui/Button";
import { Icon, type IconName } from "@/components/ui/Icon";
import { useElementStyle } from "@/components/ui/useElementStyle";
import { Thumbnail } from "@/components/Thumbnail";
import type { TaskResponse } from "@/types";
import type { ClassesConfig } from "@/api/projects";
import type { BatchResponse } from "@/api/batches";
import { ClassPalette } from "./ClassPalette";
import {
  ContinuousCreationControls,
  type ContinuousCreationControlsProps,
} from "./ContinuousCreationControls";
import { ResizeHandle } from "./ResizeHandle";
import type { BboxCreationMode } from "../stage/ImageStage.helpers";
import { QUEUE_ROW_HEIGHT, QueueRow, QueueText } from "../components/QueueRow";

const PALETTE_HEIGHT_KEY = "workbench.leftPalette.height";
const PALETTE_HEIGHT_DEFAULT = 220;
const PALETTE_HEIGHT_MIN = 112;
const PALETTE_HEIGHT_MAX = 420;

interface TaskQueuePanelProps {
  open: boolean;
  classes: string[];
  classesConfig?: ClassesConfig;
  toolLabel: string;
  toolIcon: IconName;
  activeClass: string;
  recentClasses?: string[];
  tasks: TaskResponse[];
  isTaskListLoading?: boolean;
  taskId: string | undefined;
  taskIdx: number;
  hasNextPage: boolean | undefined;
  isFetchingNextPage: boolean;
  onFetchNextPage: () => void;
  onSelectTask: (id: string) => void;
  batches?: BatchResponse[];
  selectedBatchId: string | null;
  onSelectBatch?: (batchId: string | null) => void;
  totalCount?: number;
  isOwner?: boolean;
  onGoToBatchSettings?: () => void;
  width: number;
  onResize: (w: number) => void;
  widthMin?: number;
  widthMax?: number;
  widthResetTo?: number;
  detachedQueue?: boolean;
  detachedPalette?: boolean;
  onDetachQueue?: () => void;
  onDetachPalette?: () => void;
  floatingSection?: "queue" | "palette";
  classPickable?: boolean;
  onPickClass?: (cls: string) => void;
  continuousCreation?: ContinuousCreationControlsProps & {
    onEnabledChange: (enabled: boolean) => void;
  };
  bboxCreation?: {
    mode: BboxCreationMode;
    onChange: (mode: BboxCreationMode) => void;
    disabled?: boolean;
  };
}

function cn(...classes: Array<string | false | null | undefined>): string {
  return classes.filter(Boolean).join(" ");
}

function readPaletteHeight(): number {
  if (typeof window === "undefined") return PALETTE_HEIGHT_DEFAULT;
  const raw = Number(window.localStorage.getItem(PALETTE_HEIGHT_KEY));
  if (!Number.isFinite(raw) || raw <= 0) return PALETTE_HEIGHT_DEFAULT;
  return Math.max(PALETTE_HEIGHT_MIN, Math.min(PALETTE_HEIGHT_MAX, Math.round(raw)));
}

function statusClassName(task: TaskResponse): string {
  if (task.status === "completed") return "text-status-positive";
  if (task.status === "review") return "text-status-caution";
  if (task.status === "rejected") return "text-status-danger";
  if (task.total_annotations > 0) return "text-secondary-foreground";
  if (task.total_predictions > 0) return "text-status-info";
  return "text-muted-foreground";
}

function TaskItem({
  task,
  isActive,
  onSelect,
}: {
  task: TaskResponse;
  isActive: boolean;
  onSelect: () => void;
}) {
  const isLocked = task.status === "review" || task.status === "completed";
  const isRejected = task.status === "rejected";
  const statusLabel =
    task.status === "completed"
      ? "已完成"
      : task.status === "review"
        ? "待审核"
        : task.status === "rejected"
          ? "待重做"
          : task.total_annotations > 0
            ? "进行中"
            : task.total_predictions > 0
              ? "AI 已预标"
              : "未开始";
  return (
    <QueueRow
      selected={isActive}
      tone={isRejected ? "danger" : "default"}
      aria-current={isActive || undefined}
      onClick={onSelect}
    >
      <Thumbnail src={task.thumbnail_url} blurhash={task.blurhash} width={16} height={16} />
      <div className="flex min-w-0 flex-1 items-baseline gap-0.5 @min-[240px]:gap-1">
        <QueueText
          text={task.display_id}
          className="max-w-[18%] shrink-0 font-mono text-xs text-muted-foreground @min-[240px]:max-w-[36%]"
        />
        <QueueText
          text={task.file_name}
          className={cn(
            "min-w-0 flex-1 text-sm text-foreground",
            isActive ? "font-medium" : "font-normal",
          )}
        />
      </div>
      <div className="flex shrink-0 items-center gap-0.5 @min-[240px]:gap-1">
        {task.total_annotations > 0 && (
          <span
            className="shrink-0 text-xs tabular-nums text-muted-foreground"
            title={`${task.total_annotations} 个标注`}
          >
            {task.total_annotations}
          </span>
        )}
        <span
          className={cn(
            "inline-flex shrink-0 items-center gap-0.5 text-xs font-medium @min-[240px]:gap-1",
            statusClassName(task),
          )}
          title={isLocked ? `${statusLabel} · 已锁定` : statusLabel}
        >
          {isLocked ? (
            <Icon name="lock" size={11} className="opacity-80" />
          ) : (
            <span className="size-1.5 rounded-full bg-current" />
          )}
          {statusLabel}
        </span>
      </div>
    </QueueRow>
  );
}

function VirtualInner({ height, children }: { height: number; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    ref.current?.style.setProperty("height", `${height}px`);
  }, [height]);

  return (
    <div ref={ref} className="relative">
      {children}
    </div>
  );
}

function VirtualRow({ start, children }: { start: number; children: ReactNode }) {
  const ref = useCallback(
    (node: HTMLDivElement | null) => {
      if (node) {
        node.style.setProperty("transform", `translateY(${start}px)`);
      }
    },
    [start],
  );

  return (
    <div ref={ref} className="absolute top-0 left-0 w-full">
      {children}
    </div>
  );
}

export function TaskQueuePanel({
  open,
  classes,
  classesConfig,
  toolLabel,
  toolIcon,
  activeClass,
  recentClasses,
  tasks,
  isTaskListLoading,
  taskId,
  taskIdx,
  hasNextPage,
  isFetchingNextPage,
  onFetchNextPage,
  onSelectTask,
  batches,
  selectedBatchId,
  onSelectBatch,
  totalCount,
  isOwner,
  onGoToBatchSettings,
  width,
  onResize,
  widthMin = 200,
  widthMax = 560,
  widthResetTo,
  detachedQueue = false,
  detachedPalette = false,
  onDetachQueue,
  onDetachPalette,
  floatingSection,
  classPickable = false,
  onPickClass,
  continuousCreation,
  bboxCreation,
}: TaskQueuePanelProps) {
  const parentRef = useRef<HTMLDivElement>(null);
  const [paletteHeight, setPaletteHeight] = useState(readPaletteHeight);
  const floating = Boolean(floatingSection);
  const showQueue = floatingSection ? floatingSection === "queue" : !detachedQueue;
  const showPalette = floatingSection ? floatingSection === "palette" : !detachedPalette;

  const onPaletteResize = useCallback((next: number) => {
    const clamped = Math.max(PALETTE_HEIGHT_MIN, Math.min(PALETTE_HEIGHT_MAX, Math.round(next)));
    setPaletteHeight(clamped);
    try {
      window.localStorage.setItem(PALETTE_HEIGHT_KEY, String(clamped));
    } catch {
      /* noop */
    }
  }, []);

  const sortedTasks = useMemo(() => {
    const rejected = tasks.filter((t) => t.status === "rejected");
    const rest = tasks.filter((t) => t.status !== "rejected");
    return [...rejected, ...rest];
  }, [tasks]);

  const rejectedCount = useMemo(() => tasks.filter((t) => t.status === "rejected").length, [tasks]);
  const activeTaskIndex = useMemo(
    () => sortedTasks.findIndex((t) => t.id === taskId),
    [sortedTasks, taskId],
  );

  const virtualizer = useVirtualizer({
    count: sortedTasks.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => QUEUE_ROW_HEIGHT,
    overscan: 5,
  });

  useEffect(() => {
    if (!showQueue) return;
    const virtualItems = virtualizer.getVirtualItems();
    if (!virtualItems.length) return;
    const last = virtualItems[virtualItems.length - 1];
    if (last.index >= sortedTasks.length - 10 && hasNextPage && !isFetchingNextPage) {
      onFetchNextPage();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showQueue, virtualizer.getVirtualItems(), hasNextPage, isFetchingNextPage]);

  useEffect(() => {
    if (!showQueue) return;
    if (!open || activeTaskIndex < 0) return;
    const frame = window.requestAnimationFrame(() => {
      virtualizer.scrollToIndex(activeTaskIndex, { align: "center" });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open, showQueue, activeTaskIndex, virtualizer]);

  const rootStyleRef = useElementStyle<HTMLDivElement>(
    useMemo<CSSProperties>(
      () => ({ "--left-palette-height": `${paletteHeight}px` }) as CSSProperties,
      [paletteHeight],
    ),
  );

  if (!open || (!showQueue && !showPalette)) {
    return null;
  }

  const continuousCreationDisabled =
    continuousCreation &&
    (continuousCreation.readOnly ||
      (!continuousCreation.enabled && continuousCreation.units.length === 0));

  return (
    <div
      ref={rootStyleRef}
      className={cn(
        "@container relative flex flex-col overflow-hidden border-r border-border bg-card",
        floating && "h-full border-r-0",
        showQueue !== showPalette && "[--left-palette-height:auto]",
      )}
    >
      {showQueue && (
        <>
          {batches && batches.length > 0 && onSelectBatch && (
            <div className="px-3 pt-2 pb-0">
              <DeferredFilterCombobox
                label="任务批次筛选"
                placeholder={`全部批次（${batches.length}）`}
                options={[
                  { value: "", label: `全部批次（${batches.length}）` },
                  ...batches.map((b) => {
                    const statusTag =
                      b.status === "annotating"
                        ? "标注中"
                        : b.status === "active"
                          ? "未开始"
                          : b.status === "rejected"
                            ? "已驳回"
                            : b.status === "draft"
                              ? "草稿"
                              : b.status;
                    return {
                      value: b.id,
                      label: `${b.name} · ${statusTag} (${b.completed_tasks}/${b.total_tasks})`,
                    };
                  }),
                ]}
                value={selectedBatchId ?? ""}
                emptyValue=""
                onValueChange={(next) => onSelectBatch(next || null)}
                className="w-full"
              />
            </div>
          )}

          {isOwner && (!batches || batches.length === 0) && onGoToBatchSettings && (
            <div className="mx-3 mt-1.5 flex h-8 shrink-0 items-center justify-between gap-1.5 rounded-[var(--radius-sm)] border border-dashed border-border bg-background px-2 text-xs text-muted-foreground">
              <span className="min-w-0 flex-1 truncate" title="未分批次 · 任务统一在「未归类」">
                未分批次 · 任务统一在「未归类」
              </span>
              <Button
                variant="ghost"
                size="xs"
                onClick={onGoToBatchSettings}
                className="shrink-0 whitespace-nowrap px-1.5"
              >
                前往分批
              </Button>
            </div>
          )}

          {!isOwner && (!batches || batches.length === 0) && (
            <div
              className="mx-3 mt-1.5 flex h-8 shrink-0 items-center rounded-[var(--radius-sm)] border border-dashed border-border bg-background px-2 text-xs text-muted-foreground"
              title="暂未被分派到批次 · 联系项目管理员分配"
            >
              <span className="min-w-0 flex-1 truncate">暂未被分派到批次 · 联系项目管理员分配</span>
            </div>
          )}

          <div className="flex items-center justify-between gap-2 px-3 pt-2 pb-1">
            <div className="flex min-w-0 items-center gap-1.5">
              {selectedBatchId && batches && (
                <span className="text-muted-foreground text-xs font-normal">当前批次</span>
              )}
              {rejectedCount > 0 && (
                <span
                  title={`${rejectedCount} 个任务被退回，需重做`}
                  className="inline-flex items-center gap-1 rounded-full border border-status-danger/30 bg-status-danger-soft px-1.5 py-0.5 font-sans text-xs leading-none font-semibold tabular-nums text-status-danger"
                >
                  <Icon name="warning" size={10} />
                  {rejectedCount} 待重做
                </span>
              )}
            </div>
            <div className="inline-flex items-center gap-1.5 shrink-0">
              <span
                className="font-sans text-xs tabular-nums text-muted-foreground"
                title={
                  isTaskListLoading
                    ? undefined
                    : hasNextPage
                      ? `已加载 ${tasks.length} / 共 ${totalCount ?? tasks.length}（滚动加载更多）`
                      : `共 ${totalCount ?? tasks.length}`
                }
              >
                {isTaskListLoading ? "正在加载任务队列…" : `${taskIdx + 1} / ${tasks.length}`}
                {totalCount != null && totalCount > tasks.length && (
                  <span className="opacity-70"> · 共 {totalCount}</span>
                )}
              </span>
              {onDetachQueue && !floating && (
                <button
                  type="button"
                  className="inline-flex items-center justify-center w-6 h-6 p-0 appearance-none border border-border rounded-[var(--radius-sm)] bg-background text-muted-foreground cursor-pointer hover:border-strong hover:text-foreground"
                  onClick={onDetachQueue}
                  title="分离任务队列"
                  aria-label="分离任务队列"
                >
                  <Icon name="pictureInPicture2" size={13} />
                </button>
              )}
            </div>
          </div>

          <ScrollArea ref={parentRef} className="flex-1 overflow-y-auto overscroll-contain pb-2.5">
            <VirtualInner height={virtualizer.getTotalSize()}>
              {virtualizer.getVirtualItems().map((vItem) => {
                const t = sortedTasks[vItem.index];
                if (!t) return null;
                return (
                  <VirtualRow key={vItem.key} start={vItem.start}>
                    <TaskItem
                      task={t}
                      isActive={t.id === taskId}
                      onSelect={() => onSelectTask(t.id)}
                    />
                  </VirtualRow>
                );
              })}
              {isFetchingNextPage && (
                <VirtualRow start={virtualizer.getTotalSize()}>
                  <div className="px-2.5 py-2 text-muted-foreground text-sm text-center">
                    加载更多...
                  </div>
                </VirtualRow>
              )}
            </VirtualInner>
          </ScrollArea>
        </>
      )}

      {showPalette && (
        <ScrollArea
          className={cn(
            "relative overflow-y-auto overscroll-contain py-4 pt-4 pb-2.5 border-border",
            continuousCreation ? "px-2 @min-[200px]:px-3.5" : "px-3.5",
            showQueue
              ? "flex-[0_1_var(--left-palette-height)] min-h-[112px] max-h-[min(45%,420px)] border-t"
              : "min-h-0 flex-1",
          )}
          data-testid={continuousCreation ? "continuous-creation-controls" : undefined}
        >
          {!floating && showQueue && (
            <ResizeHandle
              side="top"
              width={paletteHeight}
              onResize={onPaletteResize}
              min={PALETTE_HEIGHT_MIN}
              max={PALETTE_HEIGHT_MAX}
              resetTo={PALETTE_HEIGHT_DEFAULT}
            />
          )}
          <div className="mb-0.5 flex items-start justify-between gap-1">
            <div className="flex min-w-0 flex-wrap items-center gap-x-1 text-xs text-muted-foreground">
              <span
                className={cn(
                  "inline-flex min-w-0 items-center gap-1 text-sm font-semibold text-foreground",
                  !!continuousCreation && "h-6",
                )}
              >
                <Icon name={toolIcon} size={12} />
                <span className="truncate" title={toolLabel}>
                  {toolLabel}
                </span>
              </span>
              <span>· {classes.length} 个类别</span>
            </div>
            {continuousCreation && (
              <label
                className={cn(
                  "inline-flex h-6 shrink-0 select-none items-center gap-1 whitespace-nowrap text-sm text-foreground",
                  continuousCreationDisabled && "cursor-not-allowed opacity-50",
                )}
              >
                <WorkbenchSwitch
                  size="sm"
                  checked={continuousCreation.enabled}
                  onCheckedChange={continuousCreation.onEnabledChange}
                  disabled={continuousCreationDisabled}
                  data-testid="continuous-creation-toggle"
                />
                连续创建
              </label>
            )}
            {onDetachPalette && !floating && (
              <button
                type="button"
                className="inline-flex items-center justify-center w-6 h-6 p-0 appearance-none border border-border rounded-[var(--radius-sm)] bg-background text-muted-foreground cursor-pointer hover:border-strong hover:text-foreground"
                onClick={onDetachPalette}
                title="分离类别面板"
                aria-label="分离类别面板"
              >
                <Icon name="pictureInPicture2" size={13} />
              </button>
            )}
          </div>
          {bboxCreation && (
            <div
              className="mb-2 flex flex-wrap items-center gap-2 text-sm"
              data-testid="bbox-creation-mode"
            >
              <span className="shrink-0 text-muted-foreground">画框起点</span>
              <SegmentedControl
                aria-label="画框起点"
                value={bboxCreation.mode}
                onValueChange={(next) => {
                  if (next !== null) bboxCreation.onChange(next);
                }}
                disabled={bboxCreation.disabled}
                className="flex-1"
              >
                {(["corner", "center"] as const).map((mode) => (
                  <SegmentedControlItem
                    key={mode}
                    value={mode}
                    title={
                      mode === "corner"
                        ? "从角点拖动；按住 Alt 可临时从中心开始"
                        : "以落点为中心对称展开"
                    }
                    className="h-7 flex-1 px-2"
                  >
                    {mode === "corner" ? "角点" : "中心"}
                  </SegmentedControlItem>
                ))}
              </SegmentedControl>
            </div>
          )}
          {continuousCreation ? (
            <ContinuousCreationControls
              {...continuousCreation}
              legend={{ classes, classesConfig, recent: recentClasses, activeClass }}
            />
          ) : (
            <>
              <div className="mb-1.5 text-muted-foreground text-xs">
                {classPickable ? "点击选择放置类别" : "数字键 1-9、0 直接落框时使用"}
              </div>
              <ClassPalette
                classes={classes}
                classesConfig={classesConfig}
                recent={recentClasses}
                activeClass={activeClass}
                enableSearch={classes.length > 9}
                onPick={onPickClass}
                readOnly={!classPickable}
              />
            </>
          )}
        </ScrollArea>
      )}

      {!floating && (
        <ResizeHandle
          side="right"
          width={width}
          onResize={onResize}
          min={widthMin}
          max={widthMax}
          resetTo={widthResetTo}
        />
      )}
    </div>
  );
}
