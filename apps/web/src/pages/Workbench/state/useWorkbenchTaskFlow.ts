import { useCallback, useEffect, useMemo, useRef } from "react";
import { ApiError } from "@/api/client";
import type { TaskResponse, AnnotationResponse } from "@/types";
import type { AttributeSchema } from "@/api/projects";
import { getMissingRequired } from "../shell/AttributeForm";

interface ToastFn {
  (toast: { msg: string; sub?: string; kind?: "success" | "warning" | "error" | "" }): void;
}

export interface UseWorkbenchTaskFlowParams {
  taskId: string | undefined;
  task: TaskResponse | undefined;
  tasks: TaskResponse[];
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  fetchNextPage: () => void;
  annotationsRef: React.MutableRefObject<AnnotationResponse[]>;
  annotationsData: unknown;
  currentProject: { attribute_schema?: unknown } | undefined;
  attributeSchema?: AttributeSchema | null;
  getAttributeSchema?: (annotation: AnnotationResponse) => AttributeSchema | undefined;
  userBoxesCount: number;
  isPersonal?: boolean;
  submitBlockedReason?: string | null;
  submitBlockedReasonRef?: React.RefObject<string | null>;
  waitForPendingSaves?: () => Promise<{ ok: boolean; error?: string }>;
  isCurrentContext?: () => boolean;
  currentUserId?: string | null;
  setCurrentTaskId: (id: string) => void | Promise<boolean>;
  setSelectedId: (id: string | null) => void;
  focusRequiredAttribute?: (annotationId: string, fieldKey?: string) => void;
  pushToast: ToastFn;
  submitTaskMut: {
    isPending?: boolean;
    mutate: (id: string, opts?: { onSuccess?: () => void; onError?: (e: unknown) => void }) => void;
  };
}

export interface MissingRequiredAttribute {
  annotationId: string;
  className: string;
  fieldKey: string;
}

export interface SubmitBlockInputs {
  pendingWrites: number;
  maskSaving: boolean;
  maskDraft: boolean;
  localDraft: boolean;
  queueCount: number;
  syncError?: string | null;
}

export function resolveSubmitBlockedReason(input: SubmitBlockInputs): string | null {
  if (input.pendingWrites > 0) return "工作台写入尚未完成";
  if (input.maskSaving) return "Mask 正在保存";
  if (input.maskDraft) return "Mask 草稿尚未保存";
  if (input.localDraft) return "当前标注草稿尚未保存";
  if (input.queueCount > 0) return "离线队列仍有操作待同步";
  if (input.syncError) return input.syncError;
  return null;
}

export interface UseWorkbenchTaskFlowResult {
  navigateTask: (direction: "next" | "prev") => void;
  smartNext: (mode: "open" | "uncertain") => void;
  hasMissingRequired: boolean;
  missingRequired: MissingRequiredAttribute[];
  handleSubmitTask: () => void;
}

export function relativeTaskTargetId(
  taskIds: readonly string[],
  committedTaskId: string | undefined,
  pendingTaskId: string | null,
  direction: "next" | "prev",
): string | null {
  const baseTaskId = pendingTaskId ?? committedTaskId;
  const index = taskIds.indexOf(baseTaskId ?? "");
  if (index < 0) return null;
  const targetIndex =
    direction === "next" ? Math.min(index + 1, taskIds.length - 1) : Math.max(0, index - 1);
  return taskIds[targetIndex] === baseTaskId ? null : taskIds[targetIndex];
}

export function smartNextTaskTargetId(
  tasks: readonly Pick<TaskResponse, "id" | "status" | "total_annotations" | "total_predictions">[],
  committedTaskId: string | undefined,
  pendingTaskId: string | null,
  mode: "open" | "uncertain",
): string | null {
  const baseTaskId = pendingTaskId ?? committedTaskId;
  const idx = tasks.findIndex((t) => t.id === baseTaskId);
  const after = tasks.slice(idx + 1);
  const target =
    mode === "open"
      ? after.find((t) => t.status !== "completed" && t.total_annotations === 0)
      : [...after]
          .filter((t) => t.total_predictions > 0 && t.total_annotations === 0)
          .sort((a, b) => b.total_predictions - a.total_predictions)[0];
  return target?.id ?? null;
}

export function useWorkbenchTaskFlow(p: UseWorkbenchTaskFlowParams): UseWorkbenchTaskFlowResult {
  const {
    taskId,
    task,
    tasks,
    hasNextPage,
    isFetchingNextPage,
    fetchNextPage,
    annotationsRef,
    annotationsData,
    currentProject,
    attributeSchema,
    getAttributeSchema,
    userBoxesCount,
    isPersonal = false,
    submitBlockedReason,
    submitBlockedReasonRef,
    waitForPendingSaves,
    isCurrentContext,
    currentUserId,
    setCurrentTaskId,
    setSelectedId,
    focusRequiredAttribute,
    pushToast,
    submitTaskMut,
  } = p;
  const pendingRelativeTaskIdRef = useRef<string | null>(null);
  const submitSequenceRef = useRef(0);
  const awaitingSubmitRef = useRef(false);
  const contextKey = `${currentUserId ?? ""}:${taskId ?? ""}`;
  const currentContextKeyRef = useRef(contextKey);
  currentContextKeyRef.current = contextKey;

  useEffect(() => {
    awaitingSubmitRef.current = false;
  }, [contextKey]);

  useEffect(() => {
    const pendingTaskId = pendingRelativeTaskIdRef.current;
    if (
      !pendingTaskId ||
      pendingTaskId === taskId ||
      !tasks.some((item) => item.id === pendingTaskId)
    ) {
      pendingRelativeTaskIdRef.current = null;
    }
  }, [taskId, tasks]);

  const dispatchTaskSelection = useCallback(
    (targetTaskId: string) => {
      pendingRelativeTaskIdRef.current = targetTaskId;
      void Promise.resolve(setCurrentTaskId(targetTaskId)).then((allowed) => {
        if (allowed === false) {
          if (pendingRelativeTaskIdRef.current === targetTaskId) {
            pendingRelativeTaskIdRef.current = null;
          }
          return;
        }
        setSelectedId(null);
      });
    },
    [setCurrentTaskId, setSelectedId],
  );

  const navigateTask = useCallback(
    (direction: "next" | "prev") => {
      if (tasks.length === 0) return;
      const targetTaskId = relativeTaskTargetId(
        tasks.map((item) => item.id),
        taskId,
        pendingRelativeTaskIdRef.current,
        direction,
      );
      if (!targetTaskId) return;
      const newIdx = tasks.findIndex((item) => item.id === targetTaskId);
      if (
        direction === "next" &&
        newIdx >= tasks.length - 10 &&
        hasNextPage &&
        !isFetchingNextPage
      ) {
        fetchNextPage();
      }
      dispatchTaskSelection(targetTaskId);
    },
    [tasks, taskId, hasNextPage, isFetchingNextPage, fetchNextPage, dispatchTaskSelection],
  );

  const smartNext = useCallback(
    (mode: "open" | "uncertain") => {
      if (tasks.length === 0) return;
      const targetTaskId = smartNextTaskTargetId(
        tasks,
        taskId,
        pendingRelativeTaskIdRef.current,
        mode,
      );
      if (!targetTaskId) {
        if (hasNextPage && !isFetchingNextPage) {
          fetchNextPage();
          pushToast({ msg: "正在加载下一页任务…", kind: "warning" });
        } else {
          pushToast({
            msg: mode === "open" ? "前方已无未标注题目" : "前方已无不确定题目",
            kind: "warning",
          });
        }
        return;
      }
      dispatchTaskSelection(targetTaskId);
    },
    [
      tasks,
      taskId,
      hasNextPage,
      isFetchingNextPage,
      fetchNextPage,
      dispatchTaskSelection,
      pushToast,
    ],
  );

  const missingRequired = useMemo<MissingRequiredAttribute[]>(() => {
    const fallbackSchema =
      attributeSchema ?? (currentProject?.attribute_schema as AttributeSchema | null | undefined);
    const missing: MissingRequiredAttribute[] = [];
    for (const annotation of annotationsRef.current) {
      const schema = getAttributeSchema?.(annotation) ?? fallbackSchema;
      for (const fieldKey of getMissingRequired(
        schema ?? undefined,
        annotation.class_name,
        annotation.attributes,
      )) {
        missing.push({ annotationId: annotation.id, className: annotation.class_name, fieldKey });
      }
    }
    return missing;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [annotationsData, attributeSchema, currentProject?.attribute_schema, getAttributeSchema]);
  const hasMissingRequired = missingRequired.length > 0;

  const handleSubmitTask = useCallback(() => {
    if (!taskId || awaitingSubmitRef.current || submitTaskMut.isPending) return;
    if (hasMissingRequired) {
      const first = missingRequired[0];
      if (first) {
        setSelectedId(first.annotationId);
        focusRequiredAttribute?.(first.annotationId, first.fieldKey);
      }
      pushToast({
        msg: isPersonal ? "存在必填属性未填，无法完成" : "存在必填属性未填，无法提交",
        sub: first
          ? `对象 ${first.annotationId.slice(0, 8)}… · 字段 ${first.fieldKey}`
          : "请检查右侧标注属性表单",
        kind: "error",
      });
      return;
    }

    const sequence = ++submitSequenceRef.current;
    const submittedContextKey = currentContextKeyRef.current;
    const isStillCurrent = () =>
      submitSequenceRef.current === sequence &&
      currentContextKeyRef.current === submittedContextKey &&
      isCurrentContext?.() !== false;

    const triggerSubmit = () => {
      if (!isStillCurrent()) return;
      const blocked = submitBlockedReasonRef?.current ?? submitBlockedReason;
      if (blocked) {
        pushToast({
          msg: isPersonal ? "还有修改未保存，暂时无法完成" : "还有修改正在保存，暂时无法提交",
          sub: blocked,
          kind: "warning",
        });
        return;
      }
      submitTaskMut.mutate(taskId, {
        onSuccess: () => {
          if (!isStillCurrent()) return;
          pushToast({
            msg: isPersonal ? `已完成 ${task?.display_id}` : `已提交 ${task?.display_id} 至质检`,
            sub: `共 ${userBoxesCount} 个标注`,
            kind: "success",
          });
          navigateTask("next");
        },
        onError: (err) => {
          if (!isStillCurrent()) return;
          const detail = err instanceof ApiError ? err.detailRaw : undefined;
          const reason =
            detail && typeof detail === "object" && "reason" in detail
              ? String((detail as { reason?: unknown }).reason)
              : undefined;
          let msg = isPersonal ? "标记完成失败，请重试" : "提交失败，请重试";
          if (reason === "task_lock_taken_over") {
            msg = "该任务已在其他窗口接管编辑，当前窗口无法完成";
          } else if (reason === "task_version_conflict") {
            msg = "任务内容已更新，请刷新后重试";
          }
          pushToast({
            msg,
            sub: err instanceof Error && err.message ? err.message : undefined,
            kind: "error",
          });
        },
      });
    };

    if (waitForPendingSaves) {
      awaitingSubmitRef.current = true;
      void waitForPendingSaves()
        .then((result) => {
          awaitingSubmitRef.current = false;
          if (!isStillCurrent()) return;
          if (!result.ok) {
            pushToast({
              msg: isPersonal ? "保存失败，任务未完成" : "保存失败，暂时无法提交",
              sub: result.error ?? "草稿已保留，请重试",
              kind: "error",
            });
            return;
          }
          triggerSubmit();
        })
        .catch((err: unknown) => {
          awaitingSubmitRef.current = false;
          if (!isStillCurrent()) return;
          pushToast({
            msg: isPersonal ? "保存失败，任务未完成" : "保存失败，暂时无法提交",
            sub: err instanceof Error && err.message ? err.message : "草稿已保留，请重试",
            kind: "error",
          });
        });
      return;
    }

    triggerSubmit();
  }, [
    taskId,
    isPersonal,
    submitTaskMut,
    pushToast,
    task?.display_id,
    userBoxesCount,
    navigateTask,
    hasMissingRequired,
    missingRequired,
    submitBlockedReason,
    submitBlockedReasonRef,
    waitForPendingSaves,
    isCurrentContext,
    focusRequiredAttribute,
    setSelectedId,
  ]);

  return { navigateTask, smartNext, hasMissingRequired, missingRequired, handleSubmitTask };
}
