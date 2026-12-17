import { useCallback, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { ProjectResponse, ToolBindings } from "@/api/projects";
import { useToastStore } from "@/components/ui/Toast";
import {
  CAMERA_2D_VECTOR_TOOL_UNIT_IDS,
  THREE_D_TOOL_UNIT_IDS,
  getToolUnitGroup,
  orderedToolUnitsForDataType,
  toolUnitDisplayLabel,
  type ProjectDataType,
  type ToolUnitId,
} from "@/constants/toolUnits";
import { useUpdateProject } from "@/hooks/useProjects";
import type {
  ClassEditModalProps,
  ClassEditTargetUnitOption,
  ClassRow,
  ClassRowEditPayload,
} from "@/pages/Projects/sections/ClassEditor";
import {
  resolveClassVisual,
  type ClassRefLite,
} from "@/pages/Projects/sections/resolveClassVisual";
import {
  buildUnitBindings,
  unitBindingsToPayload,
  type UnitBindingMap,
} from "@/pages/Projects/sections/useProjectToolBindings";
import { classColorForCanvas } from "../../stage/colors";
import type { ToolId } from "../../stage/tools";
import { videoToolUnit } from "../../stage/videoToolUnits";
import { hasEnabledCamera2DToolUnits } from "../../stages/three-d/multimodalAnnotations";
import type { StageKind } from "../../stages/types";
import type { ContinuousImageCreation } from "../manualImageCreation";
import type { ThreeDTool, VideoTool } from "../useWorkbenchState";

export interface WorkbenchClassCreationTargetInput {
  project: ProjectResponse | null | undefined;
  stageKind: StageKind;
  multimodalSurface?: "3d" | "camera-2d";
  tool: ToolId;
  videoTool: VideoTool;
  threeDTool: ThreeDTool;
}

export interface ResolvedWorkbenchClassCreationTarget {
  canCreateClass: boolean;
  dataType: ProjectDataType;
  enabledUnits: ToolUnitId[];
  defaultTargetUnit: ToolUnitId | null;
  targetUnitOptions: ClassEditTargetUnitOption[];
  unitBindings: UnitBindingMap;
}

export function drawingUnitFor2DTool(tool: ToolId): ToolUnitId | null {
  switch (tool) {
    case "select":
    case "hand":
    case "canvas":
      return null;
    case "box":
    case "text-prompt":
    case "magic-box":
      return "bbox";
    case "rotated-box":
      return "rotated_bbox";
    case "polygon":
    case "mask":
    case "smart-point":
    case "smart-box":
    case "smart-scribble":
    case "exemplar":
      return "region";
    case "polyline":
      return "polyline";
    case "keypoint":
      return "keypoint";
    default: {
      const _exhaustive: never = tool;
      return _exhaustive;
    }
  }
}

export function drawingUnitForThreeDTool(threeDTool: ThreeDTool): ToolUnitId | null {
  switch (threeDTool) {
    case "select":
    case "measure":
      return null;
    case "box":
      return "lidar_box_3d";
    case "point-mask":
      return "point_mask_3d";
    default: {
      const _exhaustive: never = threeDTool;
      return _exhaustive;
    }
  }
}

function dataTypeForStage(stageKind: StageKind): ProjectDataType {
  if (stageKind === "3d") return "lidar";
  if (stageKind === "video") return "video";
  return "image";
}

export function resolveWorkbenchClassCreationTarget({
  project,
  stageKind,
  multimodalSurface,
  tool,
  videoTool,
  threeDTool,
}: WorkbenchClassCreationTargetInput): ResolvedWorkbenchClassCreationTarget {
  const dataType = dataTypeForStage(stageKind);
  if (!project) {
    return {
      canCreateClass: false,
      dataType,
      enabledUnits: [],
      defaultTargetUnit: null,
      targetUnitOptions: [],
      unitBindings: {},
    };
  }

  const unitBindings = buildUnitBindings(project);
  if (stageKind === "3d" && multimodalSurface === "camera-2d") {
    if (!hasEnabledCamera2DToolUnits(project.tool_bindings)) {
      return {
        canCreateClass: false,
        dataType,
        enabledUnits: [],
        defaultTargetUnit: null,
        targetUnitOptions: [],
        unitBindings,
      };
    }
  }

  const surfaceCandidates: readonly ToolUnitId[] =
    stageKind === "3d"
      ? multimodalSurface === "camera-2d"
        ? CAMERA_2D_VECTOR_TOOL_UNIT_IDS
        : THREE_D_TOOL_UNIT_IDS
      : orderedToolUnitsForDataType(dataType).map((group) => group.id);

  const enabledUnits = surfaceCandidates.filter((unitId) => Boolean(unitBindings[unitId]?.enabled));
  if (enabledUnits.length === 0) {
    return {
      canCreateClass: false,
      dataType,
      enabledUnits: [],
      defaultTargetUnit: null,
      targetUnitOptions: [],
      unitBindings,
    };
  }

  const activeDrawingUnit =
    stageKind === "3d" && multimodalSurface !== "camera-2d"
      ? drawingUnitForThreeDTool(threeDTool)
      : stageKind === "video"
        ? videoToolUnit(videoTool)
        : drawingUnitFor2DTool(tool);

  const defaultTargetUnit =
    activeDrawingUnit && enabledUnits.includes(activeDrawingUnit)
      ? activeDrawingUnit
      : (enabledUnits[0] ?? null);

  const allEnabledUnitsWithClasses = (Object.keys(unitBindings) as ToolUnitId[]).filter(
    (unitId) =>
      Boolean(unitBindings[unitId]?.enabled) && (unitBindings[unitId]?.classRows.length ?? 0) > 0,
  );

  const targetUnitOptions: ClassEditTargetUnitOption[] = enabledUnits.map((unitId) => ({
    unitId,
    label: toolUnitDisplayLabel(unitId, getToolUnitGroup(unitId)?.label ?? unitId, dataType),
    existingNames: (unitBindings[unitId]?.classRows ?? []).map((row) => row.name),
    linkTargets: allEnabledUnitsWithClasses
      .filter((otherId) => otherId !== unitId)
      .map((otherId) => ({
        unitId: otherId,
        unitLabel: toolUnitDisplayLabel(
          otherId,
          getToolUnitGroup(otherId)?.label ?? otherId,
          dataType,
        ),
        classRows: unitBindings[otherId]?.classRows ?? [],
      })),
  }));

  return {
    canCreateClass: defaultTargetUnit !== null,
    dataType,
    enabledUnits,
    defaultTargetUnit,
    targetUnitOptions,
    unitBindings,
  };
}

export function appendClassRowToProjectPayload(
  project: Pick<
    ProjectResponse,
    "data_type" | "type_key" | "classes" | "classes_config" | "attribute_schema" | "tool_bindings"
  >,
  targetUnitId: ToolUnitId,
  payload: Pick<ClassRowEditPayload, "name" | "color" | "alias" | "aliasTo">,
): ToolBindings {
  const trimmedName = payload.name.trim();
  if (!trimmedName) {
    throw new Error("类别名称不能为空。");
  }
  const bindings = buildUnitBindings(project);
  const targetBinding = bindings[targetUnitId];
  if (!targetBinding || !targetBinding.enabled) {
    throw new Error("目标工具未启用，请先在项目设置中启用。");
  }
  if (targetBinding.classRows.some((row) => row.name === trimmedName)) {
    throw new Error(`当前工具中已存在「${trimmedName}」，请使用其他名称。`);
  }
  const nextRow: ClassRow = {
    name: trimmedName,
    color: payload.color,
    ...(payload.alias ? { alias: payload.alias } : {}),
    ...(payload.aliasTo ? { aliasTo: payload.aliasTo } : {}),
  };
  return unitBindingsToPayload({
    ...bindings,
    [targetUnitId]: {
      ...targetBinding,
      classRows: [...targetBinding.classRows, nextRow],
    },
  });
}

export interface UseWorkbenchClassCreationParams {
  routeId: string | undefined;
  projectId: string | undefined;
  currentProject: ProjectResponse | undefined;
  isOwner: boolean;
  stageKind: StageKind;
  multimodalSurface?: "3d" | "camera-2d";
  tool: ToolId;
  videoTool: VideoTool;
  threeDTool: ThreeDTool;
  activeClass: string;
  classPickable: boolean;
  continuousCreation: ContinuousImageCreation | null;
  hasManualDraft?: boolean;
  setActiveClass: (cls: string) => void;
  setContinuousCreation: (next: ContinuousImageCreation | null) => void;
  refetchProject?: () => Promise<unknown>;
  onBeforeOpen?: () => void;
}

export interface UseWorkbenchClassCreationResult {
  canCreateClass: boolean;
  openCreateClassModal: ((triggerEl?: HTMLButtonElement | null) => void) | undefined;
  modalProps: Omit<ClassEditModalProps, "backdropBlur"> | undefined;
}

export function useWorkbenchClassCreation({
  routeId,
  projectId,
  currentProject,
  isOwner,
  stageKind,
  multimodalSurface,
  tool,
  videoTool,
  threeDTool,
  activeClass,
  classPickable,
  continuousCreation,
  hasManualDraft = false,
  setActiveClass,
  setContinuousCreation,
  refetchProject,
  onBeforeOpen,
}: UseWorkbenchClassCreationParams): UseWorkbenchClassCreationResult {
  const queryClient = useQueryClient();
  const pushToast = useToastStore((state) => state.push);
  const updateProjectMu = useUpdateProject(projectId ?? "");
  const rawTriggerRef = useRef<HTMLElement | null>(null);
  const triggerRef = useMemo<React.RefObject<HTMLElement | null>>(
    () => ({
      get current() {
        const el = rawTriggerRef.current;
        if (el?.isConnected) return el;
        if (typeof document !== "undefined") {
          return document.querySelector<HTMLElement>('[data-testid="class-palette-create-btn"]');
        }
        return null;
      },
      set current(next: HTMLElement | null) {
        rawTriggerRef.current = next;
      },
    }),
    [],
  );
  const [modalSession, setModalSession] = useState<{
    projectId: string;
    defaultUnitId: ToolUnitId;
  } | null>(null);

  const resolved = useMemo(
    () =>
      resolveWorkbenchClassCreationTarget({
        project: currentProject,
        stageKind,
        multimodalSurface,
        tool,
        videoTool,
        threeDTool,
      }),
    [currentProject, multimodalSurface, stageKind, threeDTool, tool, videoTool],
  );

  const canCreateClass = Boolean(isOwner && projectId && resolved.canCreateClass);

  const openCreateClassModal = useCallback(
    (triggerEl?: HTMLButtonElement | null) => {
      if (!canCreateClass || !projectId || !resolved.defaultTargetUnit) return;
      rawTriggerRef.current = triggerEl ?? null;
      onBeforeOpen?.();
      setModalSession({
        projectId,
        defaultUnitId: resolved.defaultTargetUnit,
      });
      void refetchProject?.();
    },
    [canCreateClass, onBeforeOpen, projectId, refetchProject, resolved.defaultTargetUnit],
  );

  const closeModal = useCallback(() => {
    setModalSession(null);
  }, []);

  const enabledProjectUnitCount = useMemo(
    () =>
      (Object.keys(resolved.unitBindings) as ToolUnitId[]).filter((unitId) =>
        Boolean(resolved.unitBindings[unitId]?.enabled),
      ).length,
    [resolved.unitBindings],
  );

  const resolveLinked = useCallback(
    (ref: ClassRefLite) => resolveClassVisual(resolved.unitBindings, { aliasTo: ref }),
    [resolved.unitBindings],
  );

  const handleSubmit = useCallback(
    async (payload: ClassRowEditPayload, selectedUnitId?: ToolUnitId): Promise<boolean> => {
      if (!isOwner || !projectId) return false;
      const targetUnitId =
        selectedUnitId ?? modalSession?.defaultUnitId ?? resolved.defaultTargetUnit;
      if (!targetUnitId) {
        throw new Error("未找到可用的目标工具单位。");
      }
      const latestProject =
        queryClient.getQueryData<ProjectResponse>(["project", projectId]) ??
        (routeId ? queryClient.getQueryData<ProjectResponse>(["project", routeId]) : undefined) ??
        currentProject;
      if (!latestProject) {
        throw new Error("项目数据暂不可用，请稍后重试。");
      }

      const tool_bindings = appendClassRowToProjectPayload(latestProject, targetUnitId, payload);
      const updatedProject = await updateProjectMu.mutateAsync({ tool_bindings });

      queryClient.setQueryData(["project", projectId], updatedProject);
      if (routeId && routeId !== projectId) {
        queryClient.setQueryData(["project", routeId], updatedProject);
      }

      const createdName = payload.name.trim();
      pushToast({
        msg: `已添加类别「${createdName}」`,
        kind: "success",
      });

      const effectiveActiveClass = continuousCreation ? continuousCreation.className : activeClass;
      if (classPickable || !effectiveActiveClass) {
        if (continuousCreation) {
          if (continuousCreation.toolUnitId === targetUnitId && !hasManualDraft) {
            setContinuousCreation({ ...continuousCreation, className: createdName });
            setActiveClass(createdName);
          }
        } else if (targetUnitId === resolved.defaultTargetUnit || !effectiveActiveClass) {
          setActiveClass(createdName);
        }
      }

      return true;
    },
    [
      activeClass,
      classPickable,
      continuousCreation,
      currentProject,
      hasManualDraft,
      isOwner,
      modalSession?.defaultUnitId,
      projectId,
      pushToast,
      queryClient,
      resolved.defaultTargetUnit,
      routeId,
      setActiveClass,
      setContinuousCreation,
      updateProjectMu,
    ],
  );

  const isModalOpen = Boolean(
    canCreateClass &&
    projectId &&
    modalSession &&
    modalSession.projectId === projectId &&
    resolved.targetUnitOptions.length > 0,
  );

  const defaultTargetOption = isModalOpen
    ? (resolved.targetUnitOptions.find((opt) => opt.unitId === modalSession!.defaultUnitId) ??
      resolved.targetUnitOptions[0])
    : undefined;

  const modalProps: Omit<ClassEditModalProps, "backdropBlur"> | undefined =
    isModalOpen && defaultTargetOption
      ? {
          mode: "create",
          row: { name: "", color: classColorForCanvas("class") },
          existingNames: defaultTargetOption.existingNames,
          targetUnits: resolved.targetUnitOptions,
          defaultTargetUnitId: defaultTargetOption.unitId,
          persistImmediately: true,
          canLink: enabledProjectUnitCount >= 2,
          linkTargets: defaultTargetOption.linkTargets ?? [],
          resolveLinked,
          returnFocusRef: triggerRef,
          onClose: closeModal,
          onSubmit: handleSubmit,
        }
      : undefined;

  return {
    canCreateClass,
    openCreateClassModal: canCreateClass ? openCreateClassModal : undefined,
    modalProps,
  };
}
