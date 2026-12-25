import { useCallback, useMemo, useRef } from "react";
import { ApiError } from "@/api/client";
import { useAcceptRejection, useReopenTask, useSkipTask, useWithdrawTask } from "@/hooks/useTasks";
import type { TaskResponse } from "@/types";
import type { SkipReason } from "../shell/SkipTaskModal";
import type {
  NavigateTask,
  PushToast,
  SmartNext,
  WorkbenchMode,
  WorkbenchModeState,
} from "./types";

interface UseAnnotateModeParams {
  mode: WorkbenchMode;
  isPersonal?: boolean;
  taskId: string | undefined;
  task: TaskResponse | undefined;
  navigateTask: NavigateTask;
  smartNext: SmartNext;
  onSubmit: () => void;
  isSubmitting: boolean;
  pushToast: PushToast;
  isCurrentContext?: () => boolean;
}

export function useAnnotateMode({
  mode,
  isPersonal = false,
  taskId,
  task,
  navigateTask,
  smartNext,
  onSubmit,
  isSubmitting,
  pushToast,
  isCurrentContext,
}: UseAnnotateModeParams): WorkbenchModeState {
  const withdrawTaskMut = useWithdrawTask();
  const reopenTaskMut = useReopenTask();
  const acceptRejectionMut = useAcceptRejection();
  const skipTaskMut = useSkipTask();
  const currentTaskIdRef = useRef(taskId);
  currentTaskIdRef.current = taskId;
  const ownsContext = useCallback(
    (ownerTaskId: string) => () =>
      currentTaskIdRef.current === ownerTaskId && isCurrentContext?.() !== false,
    [isCurrentContext],
  );

  const canWithdraw = !isPersonal && task?.status === "review" && !task?.reviewer_claimed_at;
  const canReopen = task?.status === "completed";

  const handleWithdrawTask = useCallback(() => {
    if (!taskId || !canWithdraw) return;
    const owns = ownsContext(taskId);
    withdrawTaskMut.mutate(taskId, {
      onSuccess: () => {
        if (!owns()) return;
        pushToast({ msg: "已撤回提交，可继续编辑", kind: "success" });
      },
      onError: (err) => {
        if (!owns()) return;
        const isApi = err instanceof ApiError;
        const reason = isApi
          ? (err.detailRaw as { reason?: string } | undefined)?.reason
          : undefined;
        let msg = "撤回失败，请刷新后重试";
        if (reason === "task_already_claimed") msg = "审核员已介入，无法撤回";
        else if (isApi && err.status === 403)
          msg = "只有任务的指派人可撤回（请联系管理员重新指派）";
        pushToast({ msg, kind: "error" });
      },
    });
  }, [taskId, canWithdraw, ownsContext, withdrawTaskMut, pushToast]);

  const handleReopenTask = useCallback(() => {
    if (!taskId || !canReopen) return;
    const owns = ownsContext(taskId);
    reopenTaskMut.mutate(taskId, {
      onSuccess: () =>
        owns() &&
        pushToast({
          msg: "已重开任务，可继续编辑",
          sub: isPersonal ? "改完记得重新点击完成" : "改完记得重新提交质检",
          kind: "success",
        }),
      onError: () => owns() && pushToast({ msg: "重开失败，请刷新后重试", kind: "error" }),
    });
  }, [taskId, canReopen, isPersonal, ownsContext, reopenTaskMut, pushToast]);

  const handleAcceptRejection = useCallback(() => {
    if (!taskId) return;
    const owns = ownsContext(taskId);
    acceptRejectionMut.mutate(taskId, {
      onError: () => owns() && pushToast({ kind: "error", msg: "接受退回失败，请重试" }),
    });
  }, [acceptRejectionMut, ownsContext, pushToast, taskId]);

  const handleSkipTask = useCallback(
    (reason: SkipReason, note?: string) => {
      if (!taskId) return;
      const owns = ownsContext(taskId);
      skipTaskMut.mutate(
        { taskId, reason, note },
        {
          onSuccess: () => {
            if (!owns()) return;
            pushToast({ msg: "已跳过本题，等待审核员复核", kind: "success" });
            navigateTask("next");
          },
          onError: (err) => {
            if (!owns()) return;
            const isApi = err instanceof ApiError;
            const reason = isApi
              ? (err.detailRaw as { reason?: string } | undefined)?.reason
              : undefined;
            let msg = "跳过失败，请刷新后重试";
            if (reason === "task_not_skippable") msg = "当前状态无法跳过";
            else if (reason === "invalid_skip_reason") msg = "原因无效";
            pushToast({ msg, kind: "error" });
          },
        },
      );
    },
    [taskId, ownsContext, skipTaskMut, pushToast, navigateTask],
  );

  const topbarActions = useMemo(
    () => ({
      canSubmit: task?.status !== "review" && task?.status !== "completed",
      onSubmit,
      isSubmitting,
      onSmartNextOpen: mode === "annotate" ? () => smartNext("open") : undefined,
      onSmartNextUncertain: mode === "annotate" ? () => smartNext("uncertain") : undefined,
      canWithdraw,
      canReopen,
      isWithdrawing: withdrawTaskMut.isPending,
      isReopening: reopenTaskMut.isPending,
      onWithdraw: handleWithdrawTask,
      onReopen: handleReopenTask,
      isSkipping: skipTaskMut.isPending,
      onSkip: mode === "annotate" && !isPersonal ? handleSkipTask : undefined,
    }),
    [
      task?.status,
      isPersonal,
      onSubmit,
      isSubmitting,
      mode,
      smartNext,
      canWithdraw,
      canReopen,
      withdrawTaskMut.isPending,
      reopenTaskMut.isPending,
      handleWithdrawTask,
      handleReopenTask,
      skipTaskMut.isPending,
      handleSkipTask,
    ],
  );

  return {
    isLocked: task?.status === "review" || task?.status === "completed",
    topbarActions,
    acceptRejection:
      mode === "annotate" && !isPersonal
        ? { pending: acceptRejectionMut.isPending, run: handleAcceptRejection }
        : undefined,
  };
}
