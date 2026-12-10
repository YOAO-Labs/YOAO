import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { CopyableError } from "@/components/ui/CopyableError";
import { useEffect, useState, useSyncExternalStore, memo } from "react";
import { Icon } from "@/components/ui/Icon";
import type { ReconnectState } from "@/hooks/useReconnectingWebSocket";
import type { TaskLockConflictDetail } from "@/types";
import type { VideoSegment } from "@/api/videoTracker";
import { formatDuration } from "../state/useSessionStats";
import type { WorkbenchCursorStore } from "../state/workbenchCursorStore";
import { ToolGestureHintPill, type ToolGestureHintPillProps } from "./ToolGestureHintPill";

interface PreannotationProgress {
  current: number;
  total: number;
  status: string;
}

type DiffMode = "final" | "raw" | "diff";

export type WorkbenchSaveState = "saving" | "saved" | "local" | "sync-error";

interface StatusBarProps {
  userBoxesCount: number;
  aiBoxesCount: number;
  activeClass: string;
  imageWidth: number | null;
  imageHeight: number | null;
  cursor?: { x: number; y: number } | null;
  cursorStore?: WorkbenchCursorStore;
  preannotationProgress: PreannotationProgress | null;
  preannotationConn: ReconnectState;
  preannotationRetries: number;
  avgLeadMs?: number | null;
  remainingTaskCount?: number;
  offlineQueueCount?: number;
  online?: boolean;
  onShowQueueDrawer?: () => void;
  lockRemainingMs?: number;
  lockError?: string | null;
  lockConflict?: TaskLockConflictDetail | null;
  diffMode?: DiffMode;
  onSetDiffMode?: (m: DiffMode) => void;
  activeVideoSegment?: VideoSegment | null;
  segmentLeaseError?: string | null;
  saveState?: WorkbenchSaveState;
  saveError?: string | null;
  toolHint?: ToolGestureHintPillProps | null;
}

function formatLockTime(ms: number): string {
  const m = Math.floor(ms / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  return `${m}:${String(s).padStart(2, "0")}`;
}

function cn(...classes: Array<string | false | null | undefined>): string {
  return classes.filter(Boolean).join(" ");
}

function lockStatusText(lockError: string, lockConflict?: TaskLockConflictDetail | null): string {
  if (lockError === "Lock expired") return "锁已过期";
  const name = lockConflict?.locked_by?.name?.trim();
  return name ? `${name} 正在编辑` : "他人正在编辑";
}

const EMPTY_CURSOR_SUBSCRIBE = () => () => {};
const EMPTY_CURSOR_SNAPSHOT = () => null;

const StatusCursorReadout = memo(function StatusCursorReadout({
  cursor,
  cursorStore,
  imageWidth,
  imageHeight,
}: {
  cursor?: { x: number; y: number } | null;
  cursorStore?: WorkbenchCursorStore;
  imageWidth: number;
  imageHeight: number;
}) {
  const subscribed = useSyncExternalStore(
    cursorStore ? cursorStore.subscribe : EMPTY_CURSOR_SUBSCRIBE,
    cursorStore ? cursorStore.getSnapshot : EMPTY_CURSOR_SNAPSHOT,
    EMPTY_CURSOR_SNAPSHOT,
  );
  const effective = cursor !== undefined ? cursor : subscribed;
  const cursorText = effective
    ? `(${Math.round(effective.x * imageWidth)}, ${Math.round(effective.y * imageHeight)})`
    : null;
  return (
    <span
      className="font-mono inline-grid tabular-nums text-foreground"
      data-testid="status-cursor"
    >
      <span className="invisible col-start-1 row-start-1" aria-hidden="true">
        ({imageWidth}, {imageHeight})
      </span>
      <span className="col-start-1 row-start-1">{cursorText ?? "—"}</span>
    </span>
  );
});

export function StatusBar({
  userBoxesCount,
  aiBoxesCount,
  activeClass,
  imageWidth,
  imageHeight,
  cursor,
  cursorStore,
  preannotationProgress,
  preannotationConn,
  preannotationRetries,
  avgLeadMs,
  remainingTaskCount,
  offlineQueueCount,
  online,
  onShowQueueDrawer,
  lockRemainingMs,
  lockError,
  lockConflict,
  diffMode,
  onSetDiffMode,
  activeVideoSegment,
  segmentLeaseError,
  saveState = "saved",
  saveError,
  toolHint,
}: StatusBarProps) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!activeVideoSegment?.lock_expires_at) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [activeVideoSegment?.lock_expires_at]);
  const segmentRemainingMs = activeVideoSegment?.lock_expires_at
    ? Math.max(0, new Date(activeVideoSegment.lock_expires_at).getTime() - now)
    : 0;
  const dimText = imageWidth && imageHeight ? `${imageWidth}×${imageHeight}` : "—";
  const etaText =
    avgLeadMs && remainingTaskCount && remainingTaskCount > 0
      ? `${formatDuration(avgLeadMs)}/题 · 剩 ${remainingTaskCount} · 约 ${formatDuration(avgLeadMs * remainingTaskCount)}`
      : avgLeadMs
        ? `${formatDuration(avgLeadMs)}/题`
        : "—";

  const Sep = () => <span aria-hidden className="h-3 w-px flex-shrink-0 self-center bg-border" />;
  const inlineItem = "inline-flex items-center gap-1";
  const countValue = "font-sans font-semibold tabular-nums text-foreground";
  return (
    <ScrollArea
      data-testid="workbench-status-bar"
      className="flex min-w-0 shrink-0 items-center justify-between gap-4 overflow-x-auto whitespace-nowrap border-t border-border bg-card px-3 py-1.5 text-xs text-muted-foreground [&_button]:text-xs"
    >
      <div className="flex shrink-0 items-center gap-3">
        {activeVideoSegment && (
          <>
            <span className={inlineItem}>
              <Icon name="layers" size={11} /> S{activeVideoSegment.segment_index + 1}
              <span className="tabular-nums font-medium text-foreground">
                {activeVideoSegment.start_frame}-{activeVideoSegment.end_frame}
              </span>
              <span>
                work {activeVideoSegment.work_start_frame}-{activeVideoSegment.work_end_frame}
              </span>
              {segmentRemainingMs > 0 && (
                <span
                  data-testid="segment-lease-countdown"
                  className="tabular-nums text-status-caution"
                >
                  租约 {formatLockTime(segmentRemainingMs)}
                </span>
              )}
            </span>
            <Sep />
          </>
        )}
        {segmentLeaseError && (
          <>
            <span className={cn(inlineItem, "text-status-danger")}>
              <Icon name="warning" size={11} />
              <CopyableError className="min-h-4.5" message={segmentLeaseError} />
            </span>
            <Sep />
          </>
        )}
        {lockRemainingMs !== undefined && lockRemainingMs > 0 && !lockError && (
          <>
            <span className={cn(inlineItem, lockRemainingMs < 60_000 && "text-status-caution")}>
              <Icon name="lock" size={11} /> 锁剩余{" "}
              <span data-testid="task-lock-countdown" className="font-medium tabular-nums">
                {formatLockTime(lockRemainingMs)}
              </span>
            </span>
            <Sep />
          </>
        )}
        {lockError && (
          <>
            <span className={cn(inlineItem, "text-status-danger")}>
              <Icon name="warning" size={11} /> {lockStatusText(lockError, lockConflict)}
            </span>
            <Sep />
          </>
        )}
        <span className={inlineItem}>
          <span className={countValue}>{userBoxesCount}</span>
          <span>已确认</span>
        </span>
        <Sep />
        <span className={inlineItem}>
          <Icon name="circleDot" size={11} className="text-status-info" />
          <span className={cn(countValue, aiBoxesCount > 0 && "!text-status-info")}>
            {aiBoxesCount}
          </span>
          <span>AI 待审</span>
        </span>
        <Sep />
        <span className={inlineItem}>
          当前类别
          <span
            className="max-w-44 truncate rounded bg-muted px-1.5 font-semibold text-foreground"
            title={activeClass}
          >
            {activeClass}
          </span>
        </span>
        {toolHint && (
          <>
            <Sep />
            <ToolGestureHintPill {...toolHint} />
          </>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-3">
        <span
          className={cn(
            inlineItem,
            saveState === "saving" && "text-status-info",
            saveState === "saved" && "text-status-positive",
            saveState === "local" && "text-status-caution",
            saveState === "sync-error" && "text-status-danger",
          )}
          role="status"
          aria-live="polite"
          title={saveError ?? undefined}
          data-testid="workbench-save-state"
        >
          <Icon
            name={
              saveState === "saving" ? "loader2" : saveState === "sync-error" ? "warning" : "check"
            }
            size={11}
          />
          {saveState === "saving" && "保存中…"}
          {saveState === "saved" && "已保存"}
          {saveState === "local" && "仅保存在本机"}
          {saveState === "sync-error" &&
            (saveError ? (
              <CopyableError className="min-h-4.5" message={saveError} preview="同步失败" />
            ) : (
              "同步失败"
            ))}
        </span>
        <Sep />
        {diffMode !== undefined && onSetDiffMode && (
          <>
            <SegmentedControl
              aria-label="审核图层"
              value={diffMode}
              onValueChange={(next) => {
                if (next !== null) onSetDiffMode(next);
              }}
            >
              {(["final", "raw", "diff"] as const).map((m) => (
                <SegmentedControlItem
                  key={m}
                  value={m}
                  className="h-6 px-2 leading-(--sc-leading-xs)"
                >
                  {m === "final" ? "仅最终" : m === "raw" ? "仅 AI" : "叠加"}
                </SegmentedControlItem>
              ))}
            </SegmentedControl>
            <Sep />
          </>
        )}
        {(offlineQueueCount && offlineQueueCount > 0) || online === false ? (
          <button
            type="button"
            onClick={onShowQueueDrawer}
            title={online === false ? "当前离线 · 点击查看离线队列详情" : "点击查看离线队列详情"}
            className={cn(
              "inline-flex cursor-pointer appearance-none items-center gap-1 rounded border px-2 py-0.5",
              online === false
                ? "border-status-danger/40 bg-status-danger-soft text-status-danger"
                : "border-status-caution/40 bg-status-caution-soft text-status-caution",
              !onShowQueueDrawer && "cursor-default",
            )}
          >
            <span className="font-semibold">{online === false ? "离线" : "暂存"}</span>
            <span className="font-sans tabular-nums">· {offlineQueueCount ?? 0} 操作待同步</span>
          </button>
        ) : null}
        <span title="本会话单题平均耗时与剩余 ETA（&lt; 10 题样本时显示 —）">
          ETA <span className="font-sans font-medium tabular-nums text-foreground">{etaText}</span>
        </span>
        <Sep />
        <span>
          分辨率 <span className="tabular-nums text-foreground">{dimText}</span>
        </span>
        {Boolean(imageWidth && imageHeight) && (
          <>
            <Sep />
            <span>
              光标{" "}
              <StatusCursorReadout
                cursor={cursor}
                cursorStore={cursorStore}
                imageWidth={imageWidth!}
                imageHeight={imageHeight!}
              />
            </span>
          </>
        )}
        {preannotationProgress && (
          <>
            <Sep />
            <span className="font-medium text-status-info">
              预标注{" "}
              <span className="font-sans tabular-nums">
                {preannotationProgress.current}/{preannotationProgress.total}
              </span>
            </span>
          </>
        )}
        <Sep />
        <span className="flex items-center gap-1">
          <span
            className={cn(
              "size-1.5 flex-shrink-0 rounded-full",
              preannotationConn === "open" && "bg-status-positive",
              preannotationConn === "reconnecting" && "bg-status-caution",
              preannotationConn === "failed" && "bg-muted-foreground",
            )}
          />
          {preannotationConn === "open" && "实时同步"}
          {preannotationConn === "reconnecting" && `重连中… (${preannotationRetries})`}
          {preannotationConn === "failed" && "实时进度暂停"}
        </span>
      </div>
    </ScrollArea>
  );
}
