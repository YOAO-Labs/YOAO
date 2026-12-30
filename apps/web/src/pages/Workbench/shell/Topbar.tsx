import { useCallback, useEffect, useRef, useState, lazy, Suspense } from "react";
import { Maximize2, Minimize2, Puzzle, Redo2, Undo2 } from "lucide-react";
import { Badge } from "@/components/shadcn/ui/badge";
import { Button } from "@/components/ui/Button";
import { Icon, type IconName } from "@/components/ui/Icon";
import { DropdownMenu, type DropdownItem } from "@/components/ui/DropdownMenu";
import { SkipTaskModal, type SkipReason } from "./SkipTaskModal";
import { BatchStatusBadge } from "@/components/badges/BatchStatusBadge";
import { useTheme, type Resolved } from "@/hooks/useTheme";
import { useBugDrawerStore } from "@/stores/bugDrawerStore";
import type { TaskResponse } from "@/types";
import type { VideoSegment } from "@/api/videoTracker";
import type { GuardedNavigate } from "@/utils/workbenchNavigation";
import type { WorkspaceSide, WorkspaceSideState } from "../layout/workbenchLayoutExecutor";
import { workbenchAiScopeLabel } from "../layout/workbenchPanelRegistry";
import type { SceneHeaderContext } from "../playback/playbackDockModel";
import { useLiveSceneFrame } from "../playback/liveSceneFrameStore";
import { TaskParticipantAvatars } from "./TaskParticipantAvatars";

const NotificationsPopover = lazy(() =>
  import("@/components/shell/NotificationsPopover").then((m) => ({
    default: m.NotificationsPopover,
  })),
);

interface TopbarProps {
  projectName: string;
  projectDisplayId: string;
  task: TaskResponse | undefined;
  taskIdx: number;
  taskTotal: number;
  aiRunning: boolean;
  batchStatus?: string;
  isSubmitting: boolean;
  confThreshold?: number;
  onShowHotkeys: () => void;
  onBack?: () => void;
  onToggleSide?: (side: WorkspaceSide) => void;
  sides?: Record<WorkspaceSide, WorkspaceSideState>;
  guideSlot?: React.ReactNode;
  layoutMenuSlot?: React.ReactNode;
  layoutDisabled?: boolean;
  onRunAi?: () => void;
  aiOpen?: boolean;
  aiDisabled?: boolean;
  aiDisabledReason?: string;
  isVideoTask?: boolean;
  isSceneTask?: boolean;
  sceneContext?: SceneHeaderContext | null;
  onToggleTracker?: () => void;
  trackerOpen?: boolean;
  trackerRunning?: boolean;
  trackerDisabled?: boolean;
  trackerDisabledReason?: string;
  onTogglePluginPanel?: () => void;
  pluginPanelOpen?: boolean;
  onPrev: () => void;
  onNext: () => void;
  onSubmit: () => void;
  submitDisabled?: boolean;
  onSmartNextOpen?: () => void;
  onSmartNextUncertain?: () => void;
  onOpenWorkbenchSettings?: () => void;
  canWithdraw?: boolean;
  canReopen?: boolean;
  isWithdrawing?: boolean;
  isReopening?: boolean;
  onWithdraw?: () => void;
  onReopen?: () => void;
  isSkipping?: boolean;
  onSkip?: (reason: SkipReason, note?: string) => void;
  mode?: "annotate" | "review";
  onApprove?: () => void;
  onReject?: () => void;
  isApproving?: boolean;
  isRejecting?: boolean;
  reviewInfoSlot?: React.ReactNode;
  canUndo?: boolean;
  canRedo?: boolean;
  onUndo?: () => void;
  onRedo?: () => void;
  primaryStageSlot?: React.ReactNode;
  videoSegments?: VideoSegment[];
  activeVideoSegmentId?: string | null;
  onSelectVideoSegment?: (segmentId: string | null) => void;
  submitLabel?: string;
  isPersonal?: boolean;
  onNotificationNavigate?: GuardedNavigate;
}

function cn(...xs: Array<string | false | null | undefined>): string {
  return xs.filter(Boolean).join(" ");
}

const TOPBAR_BTN_CLASS = "h-(--sc-ctrl-h-xs) text-sm";
const TOPBAR_ICON_BTN_CLASS =
  "size-(--sc-ctrl-h-xs) px-0! border-transparent rounded-md bg-transparent text-muted-foreground shadow-none hover:bg-muted hover:text-foreground";
const TOPBAR_NAV_BTN_CLASS = "size-(--sc-ctrl-h-xs) px-0!";
const TOPBAR_AI_BTN_CLASS =
  "h-(--sc-ctrl-h-xs) text-sm enabled:aria-pressed:border-foreground enabled:aria-pressed:bg-selected disabled:pointer-events-auto disabled:border-border disabled:bg-muted disabled:text-muted-foreground disabled:hover:translate-y-0 @max-[1100px]:w-(--sc-ctrl-h-xs) @max-[1100px]:px-0!";

export function Topbar({
  projectName,
  projectDisplayId,
  task,
  taskIdx,
  taskTotal,
  aiRunning,
  batchStatus,
  isSubmitting,
  confThreshold,
  onShowHotkeys,
  onBack,
  onToggleSide,
  sides = { left: "empty", right: "empty" },
  guideSlot,
  layoutMenuSlot,
  layoutDisabled = false,
  onRunAi,
  aiOpen = false,
  aiDisabled = false,
  aiDisabledReason,
  isVideoTask = false,
  isSceneTask = false,
  sceneContext = null,
  onToggleTracker,
  trackerOpen = false,
  trackerRunning = false,
  trackerDisabled = false,
  trackerDisabledReason,
  onTogglePluginPanel,
  pluginPanelOpen = false,
  onPrev,
  onNext,
  onSubmit,
  submitDisabled = false,
  onSmartNextOpen,
  onSmartNextUncertain,
  onOpenWorkbenchSettings,
  canWithdraw = false,
  canReopen = false,
  isWithdrawing = false,
  isReopening = false,
  onWithdraw,
  onReopen,
  isSkipping = false,
  onSkip,
  mode = "annotate",
  onApprove,
  onReject,
  isApproving = false,
  isRejecting = false,
  reviewInfoSlot,
  canUndo = false,
  canRedo = false,
  onUndo,
  onRedo,
  primaryStageSlot,
  videoSegments,
  activeVideoSegmentId,
  onSelectVideoSegment,
  submitLabel = "提交",
  isPersonal = false,
  onNotificationNavigate,
}: TopbarProps) {
  const { resolved, setTheme } = useTheme();
  const [themeSwap, setThemeSwap] = useState<{
    prev: Resolved;
    tick: number;
    direction: "to-dark" | "to-light";
  }>({ prev: resolved, tick: 0, direction: "to-dark" });
  if (themeSwap.prev !== resolved) {
    setThemeSwap({
      prev: resolved,
      tick: themeSwap.tick + 1,
      direction: resolved === "dark" ? "to-dark" : "to-light",
    });
  }
  const openBugDrawer = useBugDrawerStore((state) => state.openDrawer);
  const [skipOpen, setSkipOpen] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(
    () => typeof document !== "undefined" && Boolean(document.fullscreenElement),
  );
  useEffect(() => {
    if (typeof document === "undefined") return;
    const sync = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener("fullscreenchange", sync);
    return () => document.removeEventListener("fullscreenchange", sync);
  }, []);
  const toggleFullscreen = useCallback(() => {
    if (typeof document === "undefined") return;
    if (document.fullscreenElement) {
      void document.exitFullscreen?.();
    } else {
      void document.documentElement.requestFullscreen?.();
    }
  }, []);
  const status = task?.status;
  const isReview = status === "review";
  const isCompleted = status === "completed";
  const [showThr, setShowThr] = useState(false);
  const lastThrRef = useRef<number | undefined>(confThreshold);
  useEffect(() => {
    if (confThreshold === undefined) return;
    if (lastThrRef.current === undefined) {
      lastThrRef.current = confThreshold;
      return;
    }
    if (Math.abs(confThreshold - lastThrRef.current) < 1e-6) return;
    lastThrRef.current = confThreshold;
    setShowThr(true);
    const t = setTimeout(() => setShowThr(false), 1500);
    return () => clearTimeout(t);
  }, [confThreshold]);

  const indexLabel = taskTotal > 0 && taskIdx >= 0 ? `${taskIdx + 1} / ${taskTotal}` : "";
  const aiLabel = workbenchAiScopeLabel(isVideoTask || isSceneTask || Boolean(sceneContext));

  const smartItems: DropdownItem[] = [];
  if (onSmartNextOpen)
    smartItems.push({ id: "next-open", label: "下一未标注", kbd: "N", onSelect: onSmartNextOpen });
  if (onSmartNextUncertain)
    smartItems.push({
      id: "next-uncertain",
      label: "下一最不确定",
      kbd: "U",
      onSelect: onSmartNextUncertain,
    });

  const nextTheme = resolved === "dark" ? "light" : "dark";
  const themeIcon: IconName = nextTheme === "dark" ? "moon" : "sun";
  const themeActionLabel = nextTheme === "dark" ? "切到夜间" : "切到日间";
  const themeTitle = `当前${resolved === "dark" ? "夜间" : "日间"}，${themeActionLabel}`;

  const videoSegmentSelect = videoSegments && onSelectVideoSegment && (
    <select
      aria-label="当前视频分段"
      value={activeVideoSegmentId ?? ""}
      onChange={(event) => onSelectVideoSegment(event.target.value || null)}
      onKeyDown={(event) => {
        if (["ArrowUp", "ArrowDown", "Home", "End", "Enter", " "].includes(event.key)) {
          event.stopPropagation();
        }
      }}
      className="h-(--sc-ctrl-h-xs) w-28 min-w-16 shrink max-w-full rounded-md border border-border bg-card px-2 text-sm text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
    >
      {activeVideoSegmentId ? (
        <option value="">退出当前分段</option>
      ) : (
        <option value="" disabled hidden>
          选择分段
        </option>
      )}
      {activeVideoSegmentId &&
        !videoSegments.some((segment) => segment.id === activeVideoSegmentId) && (
          <option value={activeVideoSegmentId} disabled hidden>
            当前分段（未在列表中）
          </option>
        )}
      {videoSegments.map((segment) => (
        <option key={segment.id} value={segment.id} disabled={segment.status === "completed"}>
          S{segment.segment_index + 1} · {segment.start_frame}-{segment.end_frame} ·{" "}
          {segment.status}
          {segment.assignee_id ? ` · ${segment.assignee_id.slice(0, 8)}` : " · 未分配"}
        </option>
      ))}
    </select>
  );

  return (
    <div
      data-testid="workbench-topbar"
      className="@container h-(--sc-ctrl-h-sm) shrink-0 min-w-0 bg-card border-b border-border"
    >
      <div className="relative flex h-full items-center gap-3 px-4 @max-[700px]:gap-1 @max-[700px]:px-2">
        <div className="flex flex-[0_2_auto] items-center gap-2.5 min-w-0 max-w-[360px] @max-[1100px]:flex-none @max-[1100px]:gap-0">
          <div className="flex shrink-0 items-center gap-0.5">
            {onBack && (
              <Button
                variant="ghost"
                size="sm"
                onClick={onBack}
                title="返回"
                aria-label="返回"
                className={TOPBAR_ICON_BTN_CLASS}
              >
                <Icon name="arrowLeft" size={14} className="rtl:-scale-x-100" />
              </Button>
            )}
            {onToggleSide && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => onToggleSide("left")}
                disabled={layoutDisabled || sides.left === "empty"}
                title={
                  sides.left === "empty"
                    ? "画布左侧没有停靠面板"
                    : `${sides.left === "open" ? "收起" : "展开"}画布左侧所有面板`
                }
                aria-label="左侧面板"
                aria-expanded={sides.left === "open"}
                className={cn(
                  TOPBAR_ICON_BTN_CLASS,
                  "aria-expanded:bg-muted aria-expanded:text-foreground",
                )}
              >
                <Icon name={sides.left === "open" ? "panelLeftFilled" : "panelLeft"} size={14} />
              </Button>
            )}
          </div>
          <span className="shrink-0 w-px h-4 bg-border @max-[1100px]:hidden" />
          <span
            className="flex-auto min-w-0 overflow-hidden text-sm font-semibold text-foreground truncate @max-[1100px]:hidden"
            title={projectName}
          >
            {projectName}
          </span>
        </div>

        <div className="flex min-w-0 flex-auto items-center justify-center gap-1.5 [&>button]:shrink-0 @max-[1000px]:[&>button]:w-7 @max-[1000px]:[&>button]:px-0! @max-[700px]:gap-0.5">
          <div className="flex items-center gap-2 min-w-0 @max-[700px]:hidden">
            <span className="font-mono shrink-0 text-sm text-muted-foreground @max-[1400px]:hidden">
              {projectDisplayId}
            </span>
            <span className="shrink-0 w-px h-4 bg-border @max-[1400px]:hidden" />
            <span
              className="font-mono truncate text-sm font-semibold text-foreground"
              title={task?.display_id}
            >
              {task?.display_id ?? "—"}
            </span>
            <span
              className="min-w-0 max-w-[220px] overflow-hidden text-sm text-muted-foreground truncate @max-[900px]:hidden"
              title={task?.file_name ?? undefined}
            >
              {task?.file_name ?? "—"}
            </span>
            {sceneContext ? (
              <TopbarSceneContextBadge sceneContext={sceneContext} indexLabel={indexLabel} />
            ) : (
              indexLabel && (
                <span className="inline-flex h-(--sc-ctrl-h-xs) shrink-0 items-center rounded-md border border-border bg-muted px-2 font-sans text-sm font-medium tabular-nums text-muted-foreground @max-[900px]:hidden">
                  {indexLabel}
                </span>
              )
            )}
            {batchStatus === "pre_annotated" && (
              <div className="flex shrink-0 items-center @max-[1400px]:hidden">
                <BatchStatusBadge
                  status="pre_annotated"
                  className="h-(--sc-ctrl-h-xs) px-2 py-0 text-sm"
                />
              </div>
            )}
            {!isPersonal && (task?.assignee || task?.reviewer) && (
              <div className="flex shrink-0 items-center gap-2.5 @max-[900px]:hidden">
                <span className="shrink-0 w-px h-4 bg-border" />
                <TaskParticipantAvatars task={task} />
              </div>
            )}
            <span className="contents @max-[1000px]:hidden">{videoSegmentSelect}</span>
          </div>
          <span className="shrink-0 w-px h-4 bg-border @max-[700px]:hidden" />
          <Button
            size="sm"
            onClick={onPrev}
            title="上一个任务"
            aria-label="上一个任务"
            className={TOPBAR_NAV_BTN_CLASS}
          >
            <Icon name="chevLeft" size={14} className="rtl:-scale-x-100" />
          </Button>
          {mode === "review" ? (
            <>
              <Badge
                variant="outline"
                className="h-(--sc-ctrl-h-xs) border-status-info/30 bg-status-info-soft text-sm text-status-info"
              >
                审核模式
              </Badge>
              <Button
                variant="primary"
                size="sm"
                onClick={onApprove}
                disabled={isApproving || !onApprove}
                aria-label="通过"
                data-testid="review-approve"
                title="通过 (A)"
                className={TOPBAR_BTN_CLASS}
              >
                <Icon name="check" size={14} />
                <span className="@max-[1000px]:hidden">通过</span>
              </Button>
              <Button
                variant="danger"
                size="sm"
                onClick={isRejecting ? undefined : onReject}
                disabled={!onReject && !isRejecting}
                aria-disabled={isRejecting || undefined}
                aria-label="退回"
                data-testid="review-reject"
                title="退回 (R)"
                className={`${TOPBAR_BTN_CLASS} aria-disabled:opacity-50`}
              >
                <Icon name="x" size={14} />
                <span className="@max-[1000px]:hidden">退回</span>
              </Button>
            </>
          ) : !isPersonal && isReview ? (
            <Button
              variant="primary"
              size="sm"
              onClick={onWithdraw}
              disabled={!canWithdraw || isWithdrawing || !onWithdraw}
              aria-label="撤回提交"
              title={canWithdraw ? "撤回提交，回到编辑态" : "审核员已介入，无法撤回"}
              className={TOPBAR_BTN_CLASS}
            >
              <Icon name="chevLeft" size={14} className="rtl:-scale-x-100" />
              <span className="@max-[1000px]:hidden">撤回提交</span>
            </Button>
          ) : isCompleted ? (
            <Button
              variant="primary"
              size="sm"
              onClick={onReopen}
              disabled={!canReopen || isReopening || !onReopen}
              aria-label="继续编辑"
              title="重开任务，回到编辑态"
              className={TOPBAR_BTN_CLASS}
            >
              <Icon name="edit" size={14} />
              <span className="@max-[1000px]:hidden">继续编辑</span>
            </Button>
          ) : (
            <>
              <Button
                variant="primary"
                size="sm"
                onClick={onSubmit}
                disabled={isSubmitting || submitDisabled}
                title={submitLabel}
                aria-label={submitLabel}
                data-testid="workbench-submit"
                className={TOPBAR_BTN_CLASS}
              >
                <Icon name="check" size={14} />
                <span className="@max-[1000px]:hidden">{submitLabel}</span>
              </Button>
              {!isPersonal && onSkip && (
                <Button
                  size="sm"
                  onClick={() => setSkipOpen(true)}
                  disabled={isSkipping || isSubmitting}
                  title="图像损坏 / 无目标 / 不清晰时跳过本题"
                  aria-label="跳过"
                  data-testid="workbench-skip"
                  className={TOPBAR_BTN_CLASS}
                >
                  <Icon name="x" size={14} />
                  <span className="@max-[1000px]:hidden">跳过</span>
                </Button>
              )}
            </>
          )}
          <Button
            size="sm"
            onClick={onNext}
            title="下一个任务"
            aria-label="下一个任务"
            className={TOPBAR_NAV_BTN_CLASS}
          >
            <Icon name="chevRight" size={14} className="rtl:-scale-x-100" />
          </Button>

          <div className="flex shrink-0 items-center gap-1.5 @max-[1000px]:hidden">
            {mode !== "review" && onUndo && onRedo && (
              <div
                className="flex shrink-0 items-center gap-0.5"
                role="group"
                aria-label="撤销与重做"
              >
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={onUndo}
                  disabled={!canUndo}
                  title="撤销 (Ctrl+Z)"
                  aria-label="撤销 (Ctrl+Z)"
                  data-testid="topbar-undo"
                  className={TOPBAR_ICON_BTN_CLASS}
                >
                  <Undo2 className="size-3.5" />
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={onRedo}
                  disabled={!canRedo}
                  title="重做 (Ctrl+Shift+Z)"
                  aria-label="重做 (Ctrl+Shift+Z)"
                  data-testid="topbar-redo"
                  className={TOPBAR_ICON_BTN_CLASS}
                >
                  <Redo2 className="size-3.5" />
                </Button>
              </div>
            )}
            {smartItems.length > 0 && (
              <DropdownMenu
                items={smartItems}
                trigger={(trigger) => (
                  <Button
                    {...trigger}
                    variant="ghost"
                    size="sm"
                    title="智能切题 (N / U)"
                    className={cn(TOPBAR_ICON_BTN_CLASS, trigger["aria-expanded"] && "bg-muted")}
                  >
                    <Icon name="wandSparkles" size={14} />
                  </Button>
                )}
              />
            )}
            <Button
              variant="ghost"
              size="sm"
              onClick={onShowHotkeys}
              title="快捷键 (?)"
              aria-label="快捷键"
              className={cn(TOPBAR_ICON_BTN_CLASS, "font-mono text-sm")}
            >
              ?
            </Button>
          </div>
        </div>
        <div className="relative flex shrink-0 items-center justify-end gap-1.5 [&>button]:shrink-0 [&>button]:whitespace-nowrap @max-[700px]:gap-0.5">
          {reviewInfoSlot && (
            <div className="flex items-center @max-[1100px]:hidden">{reviewInfoSlot}</div>
          )}
          {showThr && confThreshold !== undefined && (
            <span className="pointer-events-none absolute end-0 top-[calc(100%+6px)] z-local-overlay inline-flex items-center gap-1.5 rounded-full border border-status-info/30 bg-status-info-soft px-2.5 py-1 font-sans text-xs leading-none font-medium tabular-nums text-status-info shadow-md">
              <span className="size-1.5 rounded-full bg-status-info" />
              阈值 {(confThreshold * 100).toFixed(0)}%
            </span>
          )}
          {primaryStageSlot && (
            <div className="flex shrink-0 items-center gap-1.5">{primaryStageSlot}</div>
          )}
          {mode === "annotate" && (
            <>
              {onToggleTracker && (
                <Button
                  size="sm"
                  onClick={onToggleTracker}
                  aria-label="追踪"
                  aria-pressed={trackerOpen}
                  disabled={trackerDisabled}
                  aria-description={trackerDisabled ? trackerDisabledReason : undefined}
                  title={
                    trackerDisabled
                      ? trackerDisabledReason
                      : trackerOpen
                        ? "聚焦画布级多目标追踪"
                        : "打开追踪面板，发现或播种多个新目标"
                  }
                  className={TOPBAR_AI_BTN_CLASS}
                  data-testid="workbench-ai-tracker"
                >
                  {trackerRunning ? (
                    <Icon
                      name="loader2"
                      size={14}
                      className="animate-spin motion-reduce:animate-none"
                    />
                  ) : (
                    <Icon name="bot" size={14} />
                  )}
                  <span className="@max-[1100px]:hidden">追踪</span>
                </Button>
              )}
              {onRunAi && (
                <Button
                  size="sm"
                  onClick={onRunAi}
                  aria-label={aiLabel}
                  aria-pressed={aiOpen}
                  disabled={aiDisabled}
                  aria-description={aiDisabled ? aiDisabledReason : undefined}
                  title={
                    aiDisabled
                      ? aiDisabledReason
                      : aiOpen
                        ? `聚焦${aiLabel} AI 面板`
                        : `打开${aiLabel} AI 面板，对${isVideoTask ? "当前帧" : "当前图片"}运行 AI`
                  }
                  className={TOPBAR_AI_BTN_CLASS}
                  data-testid="workbench-ai-single"
                >
                  {aiRunning ? (
                    <Icon
                      name="loader2"
                      size={14}
                      className="animate-spin motion-reduce:animate-none"
                    />
                  ) : (
                    <Icon name="wandSparkles" size={14} />
                  )}
                  <span className="@max-[1100px]:hidden">{aiLabel}</span>
                </Button>
              )}
            </>
          )}
          {onTogglePluginPanel && (
            <Button
              size="sm"
              onClick={onTogglePluginPanel}
              aria-label="插件面板"
              aria-pressed={pluginPanelOpen}
              title={pluginPanelOpen ? "隐藏插件面板" : "打开插件面板"}
              className={TOPBAR_AI_BTN_CLASS}
              data-testid="workbench-plugin-panel-toggle"
            >
              <Puzzle size={14} aria-hidden />
              <span className="@max-[1100px]:hidden">插件面板</span>
            </Button>
          )}
          {guideSlot && <div className="flex shrink-0 items-center">{guideSlot}</div>}
          {onNotificationNavigate && (
            <Suspense fallback={null}>
              <NotificationsPopover navigate={onNotificationNavigate} compact />
            </Suspense>
          )}
          <div className="flex items-center gap-1.5 @max-[1000px]:hidden">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => openBugDrawer()}
              title="报告 Bug / 提交反馈"
              aria-label="报告 Bug / 提交反馈"
              data-testid="workbench-report-bug"
              className={TOPBAR_ICON_BTN_CLASS}
            >
              <Icon name="bug" size={14} />
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={(event) => setTheme(nextTheme, { origin: event.currentTarget })}
              title={themeTitle}
              aria-label={themeTitle}
              className={TOPBAR_ICON_BTN_CLASS}
            >
              <span className="sc-theme-icon-stage" aria-hidden="true">
                <span
                  key={themeSwap.tick}
                  className="sc-theme-icon-glyph"
                  data-entering={themeSwap.tick > 0 ? "true" : undefined}
                  data-direction={themeSwap.direction}
                >
                  <Icon name={themeIcon} size={14} />
                </span>
              </span>
            </Button>

            <Button
              variant="ghost"
              size="sm"
              onClick={toggleFullscreen}
              title={isFullscreen ? "退出全屏" : "全屏模式"}
              aria-label={isFullscreen ? "退出全屏" : "全屏模式"}
              data-testid="topbar-fullscreen"
              className={TOPBAR_ICON_BTN_CLASS}
            >
              {isFullscreen ? (
                <Minimize2 className="size-3.5" />
              ) : (
                <Maximize2 className="size-3.5" />
              )}
            </Button>

            {onOpenWorkbenchSettings && (
              <Button
                variant="ghost"
                size="sm"
                onClick={onOpenWorkbenchSettings}
                title="工作台设置"
                aria-label="工作台设置"
                className={TOPBAR_ICON_BTN_CLASS}
              >
                <Icon name="settings" size={14} />
              </Button>
            )}
          </div>
          <div className="hidden @max-[1000px]:block">
            <DropdownMenu
              footer={videoSegmentSelect}
              items={[
                ...(mode !== "review" && onUndo
                  ? [
                      {
                        id: "undo",
                        label: "撤销",
                        kbd: "Ctrl+Z",
                        disabled: !canUndo,
                        onSelect: onUndo,
                      },
                    ]
                  : []),
                ...(mode !== "review" && onRedo
                  ? [
                      {
                        id: "redo",
                        label: "重做",
                        kbd: "Ctrl+Shift+Z",
                        disabled: !canRedo,
                        onSelect: onRedo,
                      },
                    ]
                  : []),
                ...smartItems,
                { id: "hotkeys", label: "快捷键", onSelect: onShowHotkeys },
                {
                  id: "fullscreen",
                  label: isFullscreen ? "退出全屏" : "全屏模式",
                  onSelect: toggleFullscreen,
                },
                { id: "theme", label: themeActionLabel, onSelect: () => setTheme(nextTheme) },
                { id: "bug-report", label: "报告 Bug / 提交反馈", onSelect: openBugDrawer },
                ...(onOpenWorkbenchSettings
                  ? [{ id: "settings", label: "工作台设置", onSelect: onOpenWorkbenchSettings }]
                  : []),
              ]}
              trigger={(trigger) => (
                <Button
                  {...trigger}
                  size="sm"
                  variant="ghost"
                  className={cn(TOPBAR_ICON_BTN_CLASS, trigger["aria-expanded"] && "bg-muted")}
                  title="更多工具"
                  aria-label="更多工具"
                >
                  <Icon name="more" size={14} />
                </Button>
              )}
            />
          </div>
          {layoutMenuSlot}
          {onToggleSide && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => onToggleSide("right")}
              disabled={layoutDisabled || sides.right === "empty"}
              title={
                sides.right === "empty"
                  ? "画布右侧没有停靠面板"
                  : `${sides.right === "open" ? "收起" : "展开"}画布右侧所有面板`
              }
              aria-label="右侧面板"
              aria-expanded={sides.right === "open"}
              className={cn(
                TOPBAR_ICON_BTN_CLASS,
                "aria-expanded:bg-muted aria-expanded:text-foreground",
              )}
            >
              <Icon name={sides.right === "open" ? "panelRightFilled" : "panelRight"} size={14} />
            </Button>
          )}
        </div>
      </div>
      {onSkip && (
        <SkipTaskModal
          open={skipOpen}
          isSubmitting={isSkipping}
          onClose={() => setSkipOpen(false)}
          onConfirm={(reason, note) => {
            setSkipOpen(false);
            onSkip(reason, note);
          }}
        />
      )}
    </div>
  );
}

function TopbarSceneContextBadge({
  sceneContext,
  indexLabel,
}: {
  sceneContext: SceneHeaderContext;
  indexLabel: string | null;
}) {
  const liveFrame = useLiveSceneFrame(sceneContext.sceneId);
  const currentFrame = liveFrame ?? sceneContext.currentFrame;
  return (
    <span
      data-testid="topbar-scene-context"
      className="inline-flex h-(--sc-ctrl-h-xs) max-w-[260px] shrink-0 items-center gap-1.5 rounded-md border border-border bg-muted px-2 font-sans text-sm font-medium text-foreground @max-[900px]:hidden"
      title={[
        sceneContext.sceneName ? `场景 ${sceneContext.sceneName}` : "场景任务",
        `帧 F${currentFrame} / ${sceneContext.frameCount}`,
        indexLabel ? `队列 ${indexLabel}` : null,
      ]
        .filter(Boolean)
        .join(" · ")}
    >
      {sceneContext.sceneName && (
        <span className="min-w-0 truncate text-muted-foreground">{sceneContext.sceneName}</span>
      )}
      <span className="shrink-0 tabular-nums">
        F{currentFrame}/{sceneContext.frameCount}
      </span>
    </span>
  );
}
