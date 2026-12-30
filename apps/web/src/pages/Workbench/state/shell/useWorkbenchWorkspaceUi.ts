import { hasPhysicalKey } from "../shortcutMode";
import { useCallback, useEffect, useMemo, useState, type RefObject } from "react";
import type { AnnotationResponse } from "@/types";
import type { AttributeSchema, ProjectResponse } from "@/api/projects";
import type { ToolUnitId } from "@/constants/toolUnits";
import type {
  WorkbenchWorkspaceCommands,
  WorkbenchWorkspaceState,
} from "../../layout/workbenchPanelRegistry";
import type { ClassPickerAttrEditing } from "../../shell/ClassPickerPopover";
import type { FloatingPanelRect } from "../../shell/FloatingPanelShell";
import type { PetSelectionSourceKind } from "../../shell/pet/usePetState";
import { isVideoBbox, isVideoTrack, resolveTrackAtFrame } from "../../stage/videoStageGeometry";
import { bindingKeyLabels, formatAriaKeyShortcuts } from "../hotkeyBindings";
import type { AiBox } from "../transforms";
import { attributeSchemaForUnit } from "../useToolBindings";
import { useWorkbenchShortcutPreferences } from "../useWorkbenchShortcutPreferences";
import { resolveFloatingSelectionRect } from "../useWorkbenchShellModel.helpers";
import type { useWorkbenchState } from "../useWorkbenchState";

type WorkbenchStoreState = ReturnType<typeof useWorkbenchState>;

export interface UseWorkbenchWorkspaceUiParams {
  mode: "annotate" | "review";
  isVideoTask: boolean;
  isLocked: boolean;
  lockConflict: unknown;
  lockError: unknown;
  currentProject: ProjectResponse | undefined;
  s: WorkbenchStoreState;
  diffMode: string | undefined;
  aiBoxes: AiBox[];
  visibleAnnotationsData: AnnotationResponse[];
  selectedAnnotationForPanel: AnnotationResponse | null;
  editingClassUnit: string | undefined;
  toolAttributeSchema: AttributeSchema | undefined;
  handleUpdateTrackAttributes: (ann: AnnotationResponse, next: Record<string, unknown>) => void;
  handleUpdateAttributes: (annotationId: string, next: Record<string, unknown>) => void;
  trackerUnavailableReason: string | undefined;
  propagateDialog: unknown;
  openPropagateDialog: (source: null) => void;
  workspaceCommands: RefObject<WorkbenchWorkspaceCommands | null>;
  rightOverlayInset?: number;
}

export function useWorkbenchWorkspaceUi({
  mode,
  isVideoTask,
  isLocked,
  lockConflict,
  lockError,
  currentProject,
  s,
  diffMode,
  aiBoxes,
  visibleAnnotationsData,
  selectedAnnotationForPanel,
  editingClassUnit,
  toolAttributeSchema,
  handleUpdateTrackAttributes,
  handleUpdateAttributes,
  trackerUnavailableReason,
  propagateDialog,
  openPropagateDialog,
  workspaceCommands,
  rightOverlayInset,
}: UseWorkbenchWorkspaceUiParams) {
  const selectedAiBox = useMemo(() => {
    if (!s.selectedId?.startsWith("pred-") || diffMode === "final") return null;
    return aiBoxes.find((b) => b.id === s.selectedId) ?? null;
  }, [s.selectedId, diffMode, aiBoxes]);

  const selectionSourceKind = useMemo<PetSelectionSourceKind>(() => {
    if (selectedAiBox) return "prediction";
    const ann = selectedAnnotationForPanel;
    if (!ann) return "unknown";
    if (isVideoTask) {
      if (isVideoTrack(ann)) {
        return resolveTrackAtFrame(ann.geometry, s.videoFrameIndex)?.source ?? "legacy";
      }
      if (isVideoBbox(ann)) return "legacy";
    }
    if (ann.source === "prediction_based" || ann.parent_prediction_id) return "prediction";
    return "manual";
  }, [isVideoTask, s.videoFrameIndex, selectedAiBox, selectedAnnotationForPanel]);

  const editingClassAnnotation = useMemo(
    () =>
      s.editingClass
        ? (visibleAnnotationsData.find((a) => a.id === s.editingClass!.annotationId) ?? null)
        : null,
    [s.editingClass, visibleAnnotationsData],
  );
  const editingAttributeSchema = useMemo(
    () =>
      editingClassUnit
        ? attributeSchemaForUnit(currentProject?.tool_bindings, editingClassUnit as ToolUnitId)
        : toolAttributeSchema,
    [currentProject?.tool_bindings, editingClassUnit, toolAttributeSchema],
  );
  const changeClassAttrEditing = useMemo<ClassPickerAttrEditing | undefined>(() => {
    const ann = editingClassAnnotation;
    const schema = editingAttributeSchema;
    if (!ann || !schema || (schema.fields ?? []).length === 0) return undefined;
    if (isVideoTrack(ann)) {
      const mutableFields = (schema.fields ?? []).filter((f) => f.mutable === true);
      if (mutableFields.length === 0) return undefined;
      return {
        schema: { fields: mutableFields },
        attributes: ann.attributes ?? {},
        context: "video",
        readOnly: isLocked || !!lockConflict || !!lockError,
        onChange: (next) => handleUpdateTrackAttributes(ann, next),
      };
    }
    return {
      schema,
      attributes: ann.attributes ?? {},
      context: "image",
      readOnly: isLocked,
      onChange: (next) => handleUpdateAttributes(ann.id, next),
    };
  }, [
    editingClassAnnotation,
    editingAttributeSchema,
    isLocked,
    lockConflict,
    lockError,
    handleUpdateTrackAttributes,
    handleUpdateAttributes,
  ]);

  const shortcutPrefs = useWorkbenchShortcutPreferences();
  const toolHotkeyHints = useMemo(() => {
    const out: Record<string, { label: string; alt?: string; aria?: string } | null> = {};
    for (const [id, state] of shortcutPrefs.effective) {
      if (!id.startsWith("image.tool.") && !id.startsWith("video.tool.")) continue;
      const bindings =
        shortcutPrefs.matchMode === "physical"
          ? state.bindings.filter(hasPhysicalKey)
          : state.bindings;
      if (state.disabled || state.conflictsWith.length > 0 || bindings.length === 0) {
        out[id] = null;
        continue;
      }
      out[id] = {
        label: bindingKeyLabels(bindings[0]).join("+"),
        alt: bindings.length > 1 ? bindingKeyLabels(bindings[1]).join("+") : undefined,
        aria: formatAriaKeyShortcuts(bindings, shortcutPrefs.matchMode),
      };
    }
    return out;
  }, [shortcutPrefs.effective, shortcutPrefs.matchMode]);

  const [workspaceState, setWorkspaceState] = useState<WorkbenchWorkspaceState>({
    sides: { left: "empty", right: "empty" },
    taskQueueVisible: true,
    inspectorVisible: true,
    aiTaskVisible: false,
    videoTrackerVisible: false,
    videoTrackerContentVisible: false,
    pluginPanelVisible: false,
    triViewVisible: false,
    cameraViewVisible: false,
    cameraPresentation: "floating",
    cameraDisplayState: "floating",
    canvasMaximized: false,
    taskQueueWidth: 220,
    inspectorWidth: 260,
    disabled: true,
  });
  useEffect(() => {
    if (
      mode === "annotate" &&
      isVideoTask &&
      workspaceState.videoTrackerVisible &&
      !trackerUnavailableReason &&
      !propagateDialog
    )
      openPropagateDialog(null);
  }, [
    isVideoTask,
    mode,
    openPropagateDialog,
    propagateDialog,
    trackerUnavailableReason,
    workspaceState.videoTrackerVisible,
  ]);

  const setWorkbenchLayout = s.setWorkbenchLayout;
  const floatingSelection = s.workbenchLayout.floatingSelection;
  const effectiveRightInset =
    (workspaceState.rightDockInset ?? 0) + (rightOverlayInset ?? 0) || undefined;
  const floatingSelectionPosition = useMemo(
    () => resolveFloatingSelectionRect(floatingSelection, effectiveRightInset),
    [floatingSelection, effectiveRightInset],
  );
  const onSelectionPositionChange = useCallback(
    (patch: Partial<FloatingPanelRect>) => {
      setWorkbenchLayout({
        floatingSelection: { ...floatingSelection, ...patch },
      });
    },
    [floatingSelection, setWorkbenchLayout],
  );
  const collapseSelectionCard = useCallback(() => {
    setWorkbenchLayout({
      floatingSelection: { ...floatingSelection, collapsed: true },
    });
  }, [floatingSelection, setWorkbenchLayout]);
  const expandSelectionCard = useCallback(() => {
    setWorkbenchLayout({
      floatingSelection: { ...floatingSelection, collapsed: false },
    });
  }, [floatingSelection, setWorkbenchLayout]);
  const toggleWorkspaceSide = useCallback(
    (side: "left" | "right") => workspaceCommands.current?.toggleSide(side),
    [workspaceCommands],
  );

  return {
    selectedAiBox,
    selectionSourceKind,
    changeClassAttrEditing,
    shortcutPrefs,
    toolHotkeyHints,
    workspaceState,
    setWorkspaceState,
    leftOpen: workspaceState.taskQueueVisible,
    rightOpen: workspaceState.inspectorVisible,
    leftPx: workspaceState.taskQueueWidth,
    rightPx: workspaceState.inspectorWidth,
    floatingSelection,
    floatingSelectionPosition,
    onSelectionPositionChange,
    collapseSelectionCard,
    expandSelectionCard,
    toggleWorkspaceSide,
  };
}
