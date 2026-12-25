import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { useEffect, useState, type ReactNode } from "react";
import type { TaskLockConflictDetail, TaskResponse } from "@/types";
import {
  REJECT_REASON_TYPE_LABELS,
  REJECT_REASON_TYPE_ORDER,
} from "@/pages/Review/rejectReasonTypes";
import type { WorkbenchModeState } from "../modes/types";

const BANNER_BASE =
  "flex min-h-(--sc-ctrl-h-sm) shrink-0 items-center gap-1.5 border-b border-border px-3.5 py-px text-sm";

interface WorkbenchBannersProps {
  mode: "annotate" | "review";
  isPersonal?: boolean;
  task: TaskResponse | undefined;
  contentBlockedReason?: string | null;
  contentBlockedDetail?: string | null;
  contentBlockedPending?: boolean;
  onRetryContent?: () => unknown;
  lockError: string | null;
  lockConflict?: TaskLockConflictDetail | null;
  modeBanner?: ReactNode;
  acceptRejection?: WorkbenchModeState["acceptRejection"];
}

function lockErrorText(lockError: string, lockConflict?: TaskLockConflictDetail | null): string {
  if (lockError === "Lock expired") return "任务锁已过期，请刷新页面";
  if (lockConflict?.reason === "task_lock_taken_over") {
    return lockConflict.message ?? "该任务已在其他窗口打开并接管编辑，当前窗口已切换为只读";
  }
  const name = lockConflict?.locked_by?.name?.trim();
  return name ? `该任务正被 ${name} 编辑` : "该任务正被其他用户编辑";
}

function rejectionFeedback(task: TaskResponse) {
  if (!task.reject_reason_type) return task.reject_reason;
  const type = REJECT_REASON_TYPE_ORDER.find((value) => value === task.reject_reason_type);
  const label = type ? REJECT_REASON_TYPE_LABELS[type] : task.reject_reason_type;
  return task.reject_reason ? `${label} · ${task.reject_reason}` : label;
}

export function WorkbenchBanners({
  mode,
  isPersonal = false,
  task,
  contentBlockedReason,
  contentBlockedDetail,
  contentBlockedPending = false,
  onRetryContent,
  lockError,
  lockConflict,
  modeBanner,
  acceptRejection,
}: WorkbenchBannersProps) {
  const transientPending = Boolean(
    contentBlockedReason && contentBlockedPending && !contentBlockedDetail,
  );
  const [showPendingBanner, setShowPendingBanner] = useState(false);
  useEffect(() => {
    if (!transientPending) {
      setShowPendingBanner(false);
      return;
    }
    const timer = window.setTimeout(() => setShowPendingBanner(true), 400);
    return () => window.clearTimeout(timer);
  }, [transientPending, contentBlockedReason]);
  const showContentBlockedBanner = Boolean(
    contentBlockedReason && (!transientPending || showPendingBanner),
  );
  const feedback = mode === "annotate" && task ? rejectionFeedback(task) : null;
  return (
    <>
      {showContentBlockedBanner && (
        <div role="status" className={`${BANNER_BASE} bg-status-caution-soft text-foreground`}>
          <Icon name="warning" size={13} className="flex-shrink-0" />
          <div className="min-w-0 flex-1">
            <div>{contentBlockedReason}</div>
            {contentBlockedDetail && (
              <div className="mt-0.5 break-all text-xs text-muted-foreground">
                {contentBlockedDetail}
              </div>
            )}
          </div>
          <Button size="xs" onClick={onRetryContent}>
            重读原图
          </Button>
        </div>
      )}
      {lockError && (
        <div className={`${BANNER_BASE} bg-status-danger-soft text-status-danger`}>
          <Icon name="warning" size={13} />
          {lockErrorText(lockError, lockConflict)}
        </div>
      )}

      {modeBanner}
      {mode === "review" && task?.skip_reason && (
        <div className={`${BANNER_BASE} bg-status-info-soft text-status-info`}>
          <Icon name="warning" size={13} />
          标注员跳过此题 · 可通过（无目标即视为完成）或退回重派
        </div>
      )}

      {!isPersonal && mode === "annotate" && task?.status === "review" && (
        <div className={`${BANNER_BASE} bg-status-caution-soft text-status-caution`}>
          <Icon name="check" size={13} />
          <span className="flex-1">
            已提交质检 · 等待审核
            {task.reviewer_claimed_at && <span className="ml-2 opacity-70">· 审核员已介入</span>}
          </span>
        </div>
      )}
      {mode === "annotate" && task?.status === "completed" && (
        <div className={`${BANNER_BASE} bg-status-positive-soft text-status-positive`}>
          <Icon name="check" size={13} />
          <span className="flex-1">
            {isPersonal ? "已完成 · 任务已锁定" : "已通过审核 · 任务已锁定"}
            {task.reopened_count > 0 && (
              <span className="ml-2 text-xs opacity-70">· 历史重开 {task.reopened_count} 次</span>
            )}
          </span>
        </div>
      )}
      {!isPersonal && mode === "annotate" && task?.status === "rejected" && (
        <div className="flex min-h-(--sc-ctrl-h-sm) shrink-0 items-center gap-2 border-s-2 border-status-danger bg-status-danger-soft px-3 py-px text-sm text-status-danger">
          <Icon name="warning" size={13} className="flex-shrink-0" />
          <span className="flex-1">
            <b>审核员退回</b>
            {feedback && `：${feedback}`}
          </span>
          {acceptRejection && (
            <Button
              size="xs"
              variant="danger"
              disabled={acceptRejection.pending}
              onClick={acceptRejection.run}
            >
              接受退回开始重做
            </Button>
          )}
        </div>
      )}
      {!isPersonal && mode === "annotate" && task?.status === "in_progress" && feedback && (
        <div className={`${BANNER_BASE} bg-status-caution-soft text-muted-foreground`}>
          <Icon name="rotate-ccw" size={13} className="mt-px flex-shrink-0" />
          <span>
            重做中 · <b>退回原因：</b>
            {feedback}
          </span>
        </div>
      )}
    </>
  );
}
