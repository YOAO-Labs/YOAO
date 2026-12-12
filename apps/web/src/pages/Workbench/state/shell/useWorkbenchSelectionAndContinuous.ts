import { useCallback, useEffect, useMemo, useState, type MutableRefObject } from "react";
import { useToastStore } from "@/components/ui/Toast";
import type { ProjectResponse } from "@/api/projects";
import type { Annotation, AnnotationResponse, TaskResponse } from "@/types";
import type { StageKind } from "../../stages/types";
import type { ToolUnitId } from "@/constants/toolUnits";
import { shouldConfirmAnnotationDelete } from "../deleteConfirmation";
import { MANUAL_IMAGE_TOOLS, manualImageTool } from "../manualImageCreation";
import { classesForUnit } from "../useToolBindings";
import type { useWorkbenchState } from "../useWorkbenchState";

type WorkbenchStoreState = ReturnType<typeof useWorkbenchState>;

export interface UseWorkbenchSelectionAndContinuousParams {
  mode: "annotate" | "review";
  stageKind: StageKind;
  isVideoTask: boolean;
  projectId: string | undefined;
  currentProject: ProjectResponse | undefined;
  task: TaskResponse | undefined;
  toolUnitId: ToolUnitId;
  isLockedForActions: boolean;
  s: WorkbenchStoreState;
  hasManualDraft: boolean;
  clipboard: {
    copyAnnotations: (annotations: Annotation[]) => number;
    paste: () => void;
    hasClipboard: boolean;
  };
  annotationsRef: MutableRefObject<AnnotationResponse[]>;
  handleDeleteBoxNow: (id: string) => void;
  handleBatchDeleteNow: (ids: string[]) => void;
  seedCollecting: boolean;
  requestVideoSelection: (
    id: string | null,
    opts?: { shift?: boolean; source?: "task-reset" },
  ) => void;
  needsMaskLeaveGuard: boolean;
  maskSessionContextRef: MutableRefObject<{ generation: number }>;
  maskNavigationGuardRef: MutableRefObject<() => Promise<boolean>>;
}

export function useWorkbenchSelectionAndContinuous({
  mode,
  stageKind,
  isVideoTask,
  projectId,
  currentProject,
  task,
  toolUnitId,
  isLockedForActions,
  s,
  hasManualDraft,
  clipboard,
  annotationsRef,
  handleDeleteBoxNow,
  handleBatchDeleteNow,
  seedCollecting,
  requestVideoSelection,
  needsMaskLeaveGuard,
  maskSessionContextRef,
  maskNavigationGuardRef,
}: UseWorkbenchSelectionAndContinuousParams) {
  const pushToast = useToastStore((state) => state.push);
  const [deleteConfirm, setDeleteConfirm] = useState<{
    count: number;
    onConfirm: () => void;
  } | null>(null);

  const continuousCreationAllowed =
    stageKind === "image" && mode !== "review" && !isLockedForActions && !!task;
  const continuousUnits = MANUAL_IMAGE_TOOLS.filter(
    (item) =>
      currentProject?.tool_bindings?.[item.unit]?.enabled &&
      (item.unit !== "keypoint" ||
        !!currentProject?.tool_bindings?.keypoint?.keypoint_schema?.nodes?.length),
  ).map((item) => ({
    id: item.unit,
    label: item.label,
    classes: classesForUnit(currentProject?.tool_bindings, item.unit),
  }));
  const { continuousCreation, setContinuousCreation } = s;
  useEffect(() => {
    if (isLockedForActions && s.pendingDrawing?.creation) s.setPendingDrawing(null);
  }, [isLockedForActions, s]);
  const blockCreationIntentChange = () => {
    if (!hasManualDraft) return false;
    pushToast({
      msg: "请先完成或取消当前草稿",
      sub: "按 Esc 取消草稿后再切换创建类别",
      kind: "warning",
    });
    return true;
  };
  const setContinuousEnabled = (enabled: boolean) => {
    if (blockCreationIntentChange()) return;
    if (!enabled) {
      setContinuousCreation(null);
      s.setTool("select");
      return;
    }
    if (!continuousCreationAllowed || !projectId) return;
    const selected =
      manualImageTool(s.tool) ??
      MANUAL_IMAGE_TOOLS.find((item) => item.unit === toolUnitId) ??
      MANUAL_IMAGE_TOOLS[0];
    const next = continuousUnits.some((item) => item.id === selected.unit)
      ? selected
      : MANUAL_IMAGE_TOOLS.find((item) => continuousUnits.some((unit) => unit.id === item.unit));
    if (!next) {
      pushToast({ msg: "没有可用的手工创建工具", kind: "warning" });
      return;
    }
    setContinuousCreation({ projectId, tool: next.tool, toolUnitId: next.unit, className: "" });
    s.setTool(next.tool);
  };
  const selectContinuousUnit = (unit: string) => {
    if (!continuousCreation || blockCreationIntentChange()) return;
    const next = MANUAL_IMAGE_TOOLS.find((item) => item.unit === unit);
    if (!next) return;
    setContinuousCreation({
      ...continuousCreation,
      tool: next.tool,
      toolUnitId: next.unit,
      className: "",
    });
    s.setTool(next.tool);
  };
  const pickContinuousClass = (className: string) => {
    if (
      !continuousCreation ||
      blockCreationIntentChange() ||
      !classesForUnit(currentProject?.tool_bindings, continuousCreation.toolUnitId).includes(
        className,
      )
    )
      return;
    setContinuousCreation({ ...continuousCreation, className });
    s.setActiveClass(className);
    s.setTool(continuousCreation.tool);
  };

  const imageContextMenuClipboard = useMemo(
    () => ({
      copyAnnotation: (annotation: Annotation) => clipboard.copyAnnotations([annotation]),
      paste: clipboard.paste,
      hasClipboard: clipboard.hasClipboard,
    }),
    [clipboard],
  );

  const requestDelete = useCallback(
    (count: number, run: () => void) => {
      if (count <= 0) return;
      if (!shouldConfirmAnnotationDelete(s.workbenchConfig.common.confirmDelete, count)) {
        run();
        return;
      }
      setDeleteConfirm({ count, onConfirm: run });
    },
    [s.workbenchConfig.common.confirmDelete],
  );

  const handleDeleteBox = useCallback(
    (id: string) => {
      requestDelete(1, () => handleDeleteBoxNow(id));
    },
    [handleDeleteBoxNow, requestDelete],
  );

  const handleBatchDelete = useCallback(() => {
    const persistedIds = new Set<string>();
    for (const { id } of annotationsRef.current) persistedIds.add(id);
    const ids = s.selectedIds.filter((id) => persistedIds.has(id));
    requestDelete(ids.length, () => handleBatchDeleteNow(ids));
  }, [annotationsRef, handleBatchDeleteNow, requestDelete, s.selectedIds]);

  const closeDeleteConfirm = useCallback(() => {
    setDeleteConfirm(null);
  }, []);

  const confirmDelete = useCallback(() => {
    const run = deleteConfirm?.onConfirm;
    setDeleteConfirm(null);
    run?.();
  }, [deleteConfirm]);

  const handleSelectBox = useCallback(
    (id: string | null, opts?: { shift?: boolean; source?: "task-reset" }) => {
      if (isVideoTask) {
        if (seedCollecting && id === null) {
          s.setSelectedId(null);
          return;
        }
        requestVideoSelection(id, opts);
        return;
      }
      const applySelection = () => {
        if (!id) {
          s.setSelectedId(null);
          return;
        }
        const isUserBox = annotationsRef.current.some((a) => a.id === id);
        if (opts?.shift && isUserBox) {
          s.toggleSelected(id);
        } else {
          s.setSelectedId(id);
        }
      };
      if (opts?.source !== "task-reset" && needsMaskLeaveGuard && id !== s.selectedId) {
        const startGeneration = maskSessionContextRef.current.generation;
        void maskNavigationGuardRef.current().then((allowed) => {
          if (!allowed) return;
          if (maskSessionContextRef.current.generation !== startGeneration) return;
          applySelection();
        });
        return;
      }
      applySelection();
    },
    [
      annotationsRef,
      isVideoTask,
      maskNavigationGuardRef,
      maskSessionContextRef,
      needsMaskLeaveGuard,
      seedCollecting,
      s,
      requestVideoSelection,
    ],
  );

  const enterImageRasterMaskEdit = useCallback(
    (id: string) => {
      const enter = () => {
        if (!s.selectedIds.includes(id)) {
          s.setSelectedId(id);
        } else if (s.selectedId !== id) {
          s.replaceSelected([...s.selectedIds.filter((selectedId) => selectedId !== id), id]);
        }
        s.setTool("mask");
      };
      if (needsMaskLeaveGuard && (s.selectedId !== id || s.tool !== "mask")) {
        const startGeneration = maskSessionContextRef.current.generation;
        void maskNavigationGuardRef.current().then((allowed) => {
          if (!allowed) return;
          if (maskSessionContextRef.current.generation !== startGeneration) return;
          enter();
        });
        return;
      }
      enter();
    },
    [maskNavigationGuardRef, maskSessionContextRef, needsMaskLeaveGuard, s],
  );

  return {
    deleteConfirm,
    continuousCreationAllowed,
    continuousUnits,
    continuousCreation,
    setContinuousEnabled,
    selectContinuousUnit,
    pickContinuousClass,
    imageContextMenuClipboard,
    handleDeleteBox,
    handleBatchDelete,
    closeDeleteConfirm,
    confirmDelete,
    handleSelectBox,
    enterImageRasterMaskEdit,
  };
}
