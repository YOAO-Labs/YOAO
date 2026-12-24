import { lazy, type ComponentProps } from "react";
import type { WorkbenchPreferences } from "@/api/auth";
import type { AnnotationResponse, MLBackendResponse } from "@/types";
import type { ProjectResponse } from "@/api/projects";
import type { ToolUnitId } from "@/constants/toolUnits";
import { AfterFirstOpen } from "@/components/ui/AfterFirstOpen";
import { GeometryToolBar } from "./GeometryToolBar";
import { InteractiveToolBar } from "./InteractiveToolBar";
import { ManualCreationPopover } from "./ManualCreationPopover";
import { MaskToolbar } from "./MaskToolbar";
import { SecondaryInferenceBar } from "./SecondaryInferenceBar";
import { WorkbenchOverlays } from "./WorkbenchOverlays";
import { ContextToolbarRail } from "./workbenchToolbarChrome";
import type { StageKind } from "../stages/types";
import type { BboxCreationMode } from "../stage/ImageStage.helpers";
import { isAIToolId, type ToolId } from "../stage/tools";
import { UNKNOWN_CLASS } from "../stage/colors";
import { maskSliceUnavailableReason } from "../stage/shared/geometry/maskMutationDraft";
import { MANUAL_IMAGE_TOOLS } from "../state/manualImageCreation";
import { attributeSchemaForUnit, classesForUnit } from "../state/useToolBindings";
import type { LockableField, WorkbenchConfigPatch } from "../state/useWorkbenchConfig";
import type { useWorkbenchState, VideoTool } from "../state/useWorkbenchState";
import type { useMaskEditorSession } from "../state/useMaskEditorSession";
import type { useMaskPrimaryActionOwner } from "../state/useMaskPrimaryActionOwner";
import type { useMLCapabilities } from "../state/useMLCapabilities";
import type { useBackendRouting } from "../state/useBackendRouting";
import type { useInteractiveAI } from "../state/useInteractiveAI";
import type { useAiToolModelPref } from "../state/useAiToolModelPref";
import type {
  ActiveInteractivePreset,
  ProjectInteractivePreset,
} from "../state/interactivePresets";
import type { useImageAnnotationActions } from "../stages/image/useImageAnnotationActions";
import type { resolveContextToolbar } from "../state/workbenchContextToolbar";

const MaskConfirmDialogs = lazy(() =>
  import("./MaskConfirmDialogs").then((module) => ({ default: module.MaskConfirmDialogs })),
);

type WorkbenchStoreState = ReturnType<typeof useWorkbenchState>;

export interface WorkbenchStageOverlaysProps {
  projectId: string | undefined;
  taskId: string | undefined;
  stageKind: StageKind;
  isVideoTask: boolean;
  reviewMode?: boolean;
  tool: ToolId;
  videoTool: VideoTool;
  bboxCreationMode: BboxCreationMode;
  onSetBboxCreationMode: (mode: BboxCreationMode) => void;
  workbenchConfig: WorkbenchPreferences;
  onUpdateWorkbenchConfig: (patch: WorkbenchConfigPatch) => void;
  lockedFields?: ReadonlySet<LockableField>;
  isLocked: boolean;
  isLockedForActions: boolean;
  currentProject: ProjectResponse | undefined;
  annotationsData: AnnotationResponse[] | undefined;
  videoFrameIndex: number;
  continuousCreation: WorkbenchStoreState["continuousCreation"];
  continuousCreationAllowed?: boolean;
  setContinuousEnabled: (enabled: boolean) => void;
  onPickContinuousClass?: (cls: string) => void;
  maskToolActive: boolean;
  maskEditor: ReturnType<typeof useMaskEditorSession>;
  hasPendingMaskDraft: boolean;
  maskToolbarBlockReason: ComponentProps<typeof MaskToolbar>["editBlockReason"];
  maskToolbarBaseBlockReason: string | null;
  maskCompareInteractionBlocked: boolean;
  maskPrimary: ReturnType<typeof useMaskPrimaryActionOwner>;
  runMaskInstanceOperation: ComponentProps<typeof MaskToolbar>["onRunInstanceOperation"];
  prepareMaskJoin: (
    joinMode: Parameters<NonNullable<ComponentProps<typeof MaskToolbar>["onPrepareJoin"]>>[0],
  ) => Promise<void> | void;
  prepareMaskOverlap: (
    policy: Parameters<NonNullable<ComponentProps<typeof MaskToolbar>["onPrepareOverlap"]>>[0],
  ) => Promise<void> | void;
  canPrepareMaskJoin: boolean;
  selectedImageRasterMask: AnnotationResponse | null;
  selectedVideoMask: AnnotationResponse | null;
  maskInstanceCommitting: boolean;
  maskInstanceRefreshing: boolean;
  maskInstanceCommitError: string | null;
  maskInstanceRecovery: { retry: boolean; refresh: boolean };
  maskInstancePreviewDetail: ComponentProps<typeof MaskToolbar>["instancePreviewDetail"];
  maskInstancePreviewRows: ComponentProps<typeof MaskToolbar>["instancePreviewRows"];
  maskInstanceCommitBlocked: boolean;
  openVideoMaskCorrection: ComponentProps<typeof MaskToolbar>["onCommitAndPropagate"];
  openAnnotationConversion: (annotationId: string) => void;
  videoToolConfirmationOpen: boolean;
  settleVideoToolConfirmation: (confirmed: boolean) => void;
  maskInstanceDeleteConfirmOpen: boolean;
  setMaskInstanceDeleteConfirmOpen: (open: boolean) => void;
  maskInstanceDeleteCount: number;
  confirmDestructiveMaskInstanceOperation: () => void;
  activeAiTool: ToolId;
  activeInteractivePrompt:
    | Parameters<ReturnType<typeof useBackendRouting>["candidatesFor"]>[0]
    | null;
  contextToolbar: ReturnType<typeof resolveContextToolbar>;
  canRefineSelectedMask: boolean;
  selectedMaskPromptSource: {
    annotation_id: string;
    source_version: number;
    class_name: string;
  } | null;
  mlCapabilities: ReturnType<typeof useMLCapabilities>;
  samPolarity: WorkbenchStoreState["samPolarity"];
  onSetSamPolarity: WorkbenchStoreState["setSamPolarity"];
  routing: ReturnType<typeof useBackendRouting>;
  capabilityError: string | undefined;
  retryInteractiveCapabilities: () => void;
  sam: ReturnType<typeof useInteractiveAI>;
  videoSamPendingAccept: {
    anchor: ComponentProps<typeof WorkbenchOverlays>["samPendingAnchor"];
  } | null;
  imageActions: ReturnType<typeof useImageAnnotationActions>;
  requestVideoSamAccept: () => void;
  exemplarOutputMode: WorkbenchStoreState["exemplarOutputMode"];
  effectiveSingleFrameOutputGeometry: "polygon" | "mask";
  setSingleFrameOutputGeometry: (mode: "polygon" | "mask") => void;
  nativeMaskOutputDisabledReason: string | undefined;
  handleSetExemplarOutputMode: (mode: WorkbenchStoreState["exemplarOutputMode"]) => void;
  modelPref: ReturnType<typeof useAiToolModelPref>;
  capabilityWarnings: ComponentProps<typeof InteractiveToolBar>["capabilityWarnings"];
  handleFillAttribute: ComponentProps<typeof InteractiveToolBar>["onFillAttribute"];
  backends: MLBackendResponse[];
  interactiveBackendId: string | null;
  interactiveVariantGroups: ComponentProps<typeof InteractiveToolBar>["variantGroups"];
  interactiveVariantCombos: ComponentProps<typeof InteractiveToolBar>["variantCombinations"];
  interactiveVariantSlice: Record<string, string>;
  interactiveProjectVariantSlice: Record<string, string>;
  handleInteractiveVariantChange: (next: Record<string, unknown>) => void;
  interactiveParamsSchema: ComponentProps<typeof InteractiveToolBar>["paramsSchema"];
  interactivePrimaryParamsSchema?: ComponentProps<typeof InteractiveToolBar>["primaryParamsSchema"];
  interactiveAdvancedParamsSchema?: ComponentProps<
    typeof InteractiveToolBar
  >["advancedParamsSchema"];
  interactiveParamsValue: ComponentProps<typeof InteractiveToolBar>["paramsValue"];
  handleInteractiveParamsChange: ComponentProps<typeof InteractiveToolBar>["onParamsChange"];
  interactivePresets?: readonly ProjectInteractivePreset[];
  activeInteractivePreset?: ActiveInteractivePreset | null;
  hasPresetTempEdits?: boolean;
  presetHotkeys?: Readonly<Record<string, string>>;
  onSelectInteractivePreset?: (backendId: string, modeId: string) => void;
  onExitInteractivePreset?: () => void;
  onResetPresetParams?: () => void;
  onSelectInteractiveBackend?: (backendId: string) => void;
  onSelectActiveModelId?: (modelId: string) => void;
  selectedAnnotationForPanel: AnnotationResponse | null;
  canUseSecondaryInference: boolean;
  projectAttributeKeys: Set<string>;
  handleEnsureAttributeFields: ComponentProps<
    typeof SecondaryInferenceBar
  >["onEnsureAttributeFields"];
  pendingDrawing: WorkbenchStoreState["pendingDrawing"];
  editingClass: WorkbenchStoreState["editingClass"];
  videoSamPendingGeom: ComponentProps<typeof WorkbenchOverlays>["samPendingGeom"];
  samPendingGeom: ComponentProps<typeof WorkbenchOverlays>["samPendingGeom"];
  videoSamDefaultClass: ComponentProps<typeof WorkbenchOverlays>["samDefaultClass"];
  samDefaultClass: ComponentProps<typeof WorkbenchOverlays>["samDefaultClass"];
  batchChanging: boolean;
  batchChangeTarget: ComponentProps<typeof WorkbenchOverlays>["batchChangeTarget"];
  batchChangeToolUnitId: string | null | undefined;
  stageGeom: ComponentProps<typeof WorkbenchOverlays>["stageGeom"];
  imageViewport: ComponentProps<typeof WorkbenchOverlays>["imageViewport"];
  classes: string[];
  editingClassClasses: string[];
  recentClasses: string[];
  activeClass: string;
  handlePickPendingClassAny: ComponentProps<typeof WorkbenchOverlays>["onPickPendingClass"];
  handlePickPendingClass: ComponentProps<typeof ManualCreationPopover>["onPickClass"];
  handleCancelPending: ComponentProps<typeof WorkbenchOverlays>["onCancelPending"];
  handleCommitChangeClass: ComponentProps<typeof WorkbenchOverlays>["onCommitChangeClass"];
  handleChangeClassKeepOpen: ComponentProps<typeof WorkbenchOverlays>["onChangeClassKeepOpen"];
  changeClassAttrEditing: ComponentProps<typeof WorkbenchOverlays>["changeClassAttrEditing"];
  handleCancelChangeClass: ComponentProps<typeof WorkbenchOverlays>["onCancelChangeClass"];
  handleVideoSamCommitClass: ComponentProps<typeof WorkbenchOverlays>["onSamCommitClass"];
  handleSamCommitClass: ComponentProps<typeof WorkbenchOverlays>["onSamCommitClass"];
  handleVideoSamCancelClass: ComponentProps<typeof WorkbenchOverlays>["onSamCancelClass"];
  handleSamCancelClass: ComponentProps<typeof WorkbenchOverlays>["onSamCancelClass"];
  handleCommitBatchChangeClass: ComponentProps<
    typeof WorkbenchOverlays
  >["onCommitBatchChangeClass"];
  handleCancelBatchChange: ComponentProps<typeof WorkbenchOverlays>["onCancelBatchChange"];
}

export function WorkbenchStageOverlays(props: WorkbenchStageOverlaysProps) {
  const {
    projectId,
    taskId,
    stageKind,
    isVideoTask,
    reviewMode = false,
    tool,
    videoTool,
    bboxCreationMode,
    onSetBboxCreationMode,
    workbenchConfig,
    onUpdateWorkbenchConfig,
    lockedFields,
    isLocked,
    isLockedForActions,
    currentProject,
    annotationsData,
    videoFrameIndex,
    continuousCreation,
    continuousCreationAllowed = true,
    setContinuousEnabled,
    onPickContinuousClass,
    maskToolActive,
    maskEditor,
    hasPendingMaskDraft,
    maskToolbarBlockReason,
    maskToolbarBaseBlockReason,
    maskCompareInteractionBlocked,
    maskPrimary,
    runMaskInstanceOperation,
    prepareMaskJoin,
    prepareMaskOverlap,
    canPrepareMaskJoin,
    selectedImageRasterMask,
    selectedVideoMask,
    maskInstanceCommitting,
    maskInstanceRefreshing,
    maskInstanceCommitError,
    maskInstanceRecovery,
    maskInstancePreviewDetail,
    maskInstancePreviewRows,
    maskInstanceCommitBlocked,
    openVideoMaskCorrection,
    openAnnotationConversion,
    videoToolConfirmationOpen,
    settleVideoToolConfirmation,
    maskInstanceDeleteConfirmOpen,
    setMaskInstanceDeleteConfirmOpen,
    maskInstanceDeleteCount,
    confirmDestructiveMaskInstanceOperation,
    activeAiTool,
    activeInteractivePrompt,
    contextToolbar,
    canRefineSelectedMask,
    selectedMaskPromptSource,
    mlCapabilities,
    samPolarity,
    onSetSamPolarity,
    routing,
    capabilityError,
    retryInteractiveCapabilities,
    sam,
    videoSamPendingAccept,
    imageActions,
    requestVideoSamAccept,
    exemplarOutputMode,
    effectiveSingleFrameOutputGeometry,
    setSingleFrameOutputGeometry,
    nativeMaskOutputDisabledReason,
    handleSetExemplarOutputMode,
    modelPref,
    capabilityWarnings,
    handleFillAttribute,
    backends,
    interactiveBackendId,
    interactiveVariantGroups,
    interactiveVariantCombos,
    interactiveVariantSlice,
    interactiveProjectVariantSlice,
    handleInteractiveVariantChange,
    interactiveParamsSchema,
    interactivePrimaryParamsSchema,
    interactiveAdvancedParamsSchema,
    interactiveParamsValue,
    handleInteractiveParamsChange,
    interactivePresets,
    activeInteractivePreset,
    hasPresetTempEdits,
    presetHotkeys,
    onSelectInteractivePreset,
    onExitInteractivePreset,
    onResetPresetParams,
    onSelectInteractiveBackend,
    onSelectActiveModelId,
    selectedAnnotationForPanel,
    canUseSecondaryInference,
    projectAttributeKeys,
    handleEnsureAttributeFields,
    pendingDrawing,
    editingClass,
    videoSamPendingGeom,
    samPendingGeom,
    videoSamDefaultClass,
    samDefaultClass,
    batchChanging,
    batchChangeTarget,
    batchChangeToolUnitId,
    stageGeom,
    imageViewport,
    classes,
    editingClassClasses,
    recentClasses,
    activeClass,
    handlePickPendingClassAny,
    handlePickPendingClass,
    handleCancelPending,
    handleCommitChangeClass,
    handleChangeClassKeepOpen,
    changeClassAttrEditing,
    handleCancelChangeClass,
    handleVideoSamCommitClass,
    handleSamCommitClass,
    handleVideoSamCancelClass,
    handleSamCancelClass,
    handleCommitBatchChangeClass,
    handleCancelBatchChange,
  } = props;

  return (
    <>
      {continuousCreation && stageKind === "image" && (
        <div
          role="status"
          data-testid="continuous-creation-status"
          className="absolute left-1/2 top-2 z-overlay flex min-h-(--sc-ctrl-h-sm) -translate-x-1/2 items-center gap-2 rounded-md border border-border bg-card px-3 text-xs shadow-sm pointer-events-auto"
        >
          <span>
            连续创建 · {continuousCreation.className || "请选择类别"} ·{" "}
            {MANUAL_IMAGE_TOOLS.find((item) => item.tool === continuousCreation.tool)?.label}
          </span>
          <button
            type="button"
            className="rounded-sm px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
            onClick={() => setContinuousEnabled(false)}
          >
            退出连续创建
          </button>
        </div>
      )}
      <ContextToolbarRail>
        {!maskToolActive &&
          !isAIToolId(activeAiTool) &&
          contextToolbar !== "tracker" &&
          contextToolbar !== "recovery" &&
          stageKind !== "3d" &&
          !reviewMode && (
            <GeometryToolBar
              stageKind={stageKind}
              tool={tool}
              videoTool={videoTool}
              readOnly={isLocked}
              bboxCreationMode={bboxCreationMode}
              onSetBboxCreationMode={onSetBboxCreationMode}
              continuousEnabled={Boolean(continuousCreation)}
              continuousAllowed={continuousCreationAllowed}
              continuousClassName={continuousCreation?.className}
              continuousClasses={classes}
              onSetContinuousEnabled={stageKind === "image" ? setContinuousEnabled : undefined}
              onPickContinuousClass={onPickContinuousClass}
              config={workbenchConfig}
              onUpdateConfig={onUpdateWorkbenchConfig}
              lockedFields={lockedFields}
            />
          )}
        {maskToolActive && (
          <MaskToolbar
            active={maskEditor.active}
            tool={maskEditor.tool}
            brushShape={maskEditor.brushShape}
            connectivity={maskEditor.connectivity}
            radius={maskEditor.radius}
            dirty={hasPendingMaskDraft}
            phase={maskEditor.phase}
            canUndo={maskEditor.canUndo}
            canRedo={maskEditor.canRedo}
            operationPreview={maskEditor.operationPreview}
            instanceOperationPreview={maskEditor.instanceOperationPreview}
            operationStatus={maskEditor.operationStatus}
            operationError={maskEditor.operationError}
            canEdit={maskToolbarBlockReason === null}
            canCommit={maskToolbarBaseBlockReason === null}
            interactionFrozen={maskCompareInteractionBlocked}
            largeCanvas={maskEditor.backend === "tiled"}
            editBlockReason={maskToolbarBlockReason}
            onSetTool={maskEditor.setTool}
            onSetBrushShape={maskEditor.setBrushShape}
            onSetConnectivity={maskEditor.setConnectivity}
            onSetRadius={maskEditor.setRadius}
            actions={maskPrimary.actions}
            onPrimaryAction={() => void maskPrimary.runPrimary()}
            onSecondaryAction={() => void maskPrimary.runSecondary()}
            onRunOperation={maskEditor.runOperation}
            onRunInstanceOperation={runMaskInstanceOperation}
            onPrepareJoin={(joinMode) => void prepareMaskJoin(joinMode)}
            onPrepareOverlap={(policy) => void prepareMaskOverlap(policy)}
            canPrepareJoin={canPrepareMaskJoin}
            joinSupportsReplace={!isVideoTask}
            sliceUnavailableReason={
              isVideoTask
                ? undefined
                : maskSliceUnavailableReason(selectedImageRasterMask ?? null, annotationsData ?? [])
            }
            instanceCommitting={maskInstanceCommitting}
            instanceRefreshing={maskInstanceRefreshing}
            instanceCommitError={maskInstanceCommitError}
            instanceCanRetry={maskInstanceRecovery.retry}
            instanceCanRefresh={maskInstanceRecovery.refresh}
            instancePreviewDetail={maskInstancePreviewDetail}
            instancePreviewRows={maskInstancePreviewRows}
            instanceCommitBlocked={maskInstanceCommitBlocked}
            onUndo={maskEditor.undo}
            onRedo={maskEditor.redo}
            onCommitAndPropagate={
              isVideoTask && selectedVideoMask ? openVideoMaskCorrection : undefined
            }
            onOpenConversion={
              isVideoTask
                ? selectedVideoMask
                  ? () => openAnnotationConversion(selectedVideoMask.id)
                  : undefined
                : selectedImageRasterMask
                  ? () => openAnnotationConversion(selectedImageRasterMask.id)
                  : undefined
            }
          />
        )}
        {(isAIToolId(activeAiTool) || (stageKind !== "3d" && capabilityError)) && (
          <InteractiveToolBar
            presentationHidden={contextToolbar !== "interactive" && contextToolbar !== "recovery"}
            presentationKey={JSON.stringify([
              projectId,
              taskId,
              activeAiTool,
              isVideoTask ? videoFrameIndex : "image",
              canRefineSelectedMask ? selectedMaskPromptSource : null,
            ])}
            tool={isAIToolId(activeAiTool) ? activeAiTool : "smart-point"}
            capabilityRecoveryOnly={!isAIToolId(activeAiTool)}
            backendName={mlCapabilities.capability?.name}
            capability={mlCapabilities.capability}
            samPolarity={samPolarity}
            onSetSamPolarity={onSetSamPolarity}
            isLoading={routing.isLoading || mlCapabilities.isLoading}
            isError={!!capabilityError}
            capabilityError={capabilityError}
            onRetryCapabilities={retryInteractiveCapabilities}
            isCapabilityRetrying={routing.isFetching || mlCapabilities.isFetching}
            isRunning={sam.isRunning}
            inferenceError={sam.error}
            candidateCount={sam.candidates.length}
            activeCandidateIndex={sam.activeIdx}
            canAcceptCandidates={sam.canAcceptCandidates && !isLockedForActions}
            candidateActionPending={
              isVideoTask ? videoSamPendingAccept !== null : imageActions.samClassPickerActive
            }
            onCycleCandidate={sam.cycle}
            onAcceptCandidate={isVideoTask ? requestVideoSamAccept : imageActions.requestSamAccept}
            onCancelCandidates={sam.cancel}
            canRetry={sam.canRetry}
            onRetry={sam.retryLast}
            exemplarOutputMode={exemplarOutputMode}
            singleFrameOutputGeometry={effectiveSingleFrameOutputGeometry}
            onSetSingleFrameOutputGeometry={setSingleFrameOutputGeometry}
            nativeMaskOutputDisabledReason={nativeMaskOutputDisabledReason}
            maskPromptSourceLabel={
              canRefineSelectedMask && selectedMaskPromptSource
                ? `精修 Mask · ${selectedMaskPromptSource.class_name}`
                : undefined
            }
            onSetExemplarOutputMode={(mode) => {
              handleSetExemplarOutputMode(mode);
              sam.rerunExemplar(mode);
            }}
            exemplarText={sam.exemplarText}
            onSetExemplarText={sam.setExemplarText}
            exemplarThreshold={sam.exemplarThreshold}
            onSetExemplarThreshold={sam.setExemplarThreshold}
            exemplarThresholdDefault={((): number | undefined => {
              const def = (
                mlCapabilities.paramsSchema?.properties?.score_threshold as
                  | { default?: unknown }
                  | undefined
              )?.default;
              return typeof def === "number" ? def : undefined;
            })()}
            hasPromptSession={
              sam.sessionPoints.length > 0 ||
              sam.sessionScribbles.length > 0 ||
              sam.sessionExemplars.length > 0
            }
            exemplarSessionActive={sam.sessionExemplars.length > 0}
            models={mlCapabilities.models}
            activeModelId={mlCapabilities.activeModelId}
            onSetActiveModelId={
              onSelectActiveModelId ??
              ((id) => {
                mlCapabilities.setActiveModelId(id);
                modelPref.save(id);
              })
            }
            capabilityWarnings={capabilityWarnings}
            onFillAttribute={handleFillAttribute}
            interactiveBackends={(activeInteractivePrompt
              ? routing.candidatesFor(activeInteractivePrompt)
              : []
            )
              .map((id) => backends.find((b) => b.id === id))
              .filter((b): b is MLBackendResponse => !!b)}
            selectedInteractiveId={interactiveBackendId}
            onSelectInteractive={onSelectInteractiveBackend ?? routing.setPreferredInteractiveId}
            variantGroups={interactiveVariantGroups}
            variantCombinations={interactiveVariantCombos}
            variantDefaults={interactiveVariantSlice}
            variantValue={interactiveProjectVariantSlice}
            onVariantChange={handleInteractiveVariantChange}
            paramsSchema={interactiveParamsSchema}
            primaryParamsSchema={interactivePrimaryParamsSchema}
            advancedParamsSchema={interactiveAdvancedParamsSchema}
            paramsValue={interactiveParamsValue}
            onParamsChange={handleInteractiveParamsChange}
            presets={interactivePresets}
            activePreset={activeInteractivePreset}
            hasPresetTempEdits={hasPresetTempEdits}
            presetHotkeys={presetHotkeys}
            onSelectPreset={onSelectInteractivePreset}
            onExitPreset={onExitInteractivePreset}
            onResetPresetParams={onResetPresetParams}
          />
        )}
        {selectedAnnotationForPanel && canUseSecondaryInference && (
          <SecondaryInferenceBar
            presentationHidden={contextToolbar !== "secondary"}
            projectId={projectId}
            taskId={selectedAnnotationForPanel.task_id}
            annotation={selectedAnnotationForPanel}
            readOnly={isLocked}
            existingAttributeKeys={projectAttributeKeys}
            onEnsureAttributeFields={handleEnsureAttributeFields}
          />
        )}
      </ContextToolbarRail>
      <AfterFirstOpen
        open={
          videoToolConfirmationOpen ||
          maskPrimary.emptyConfirmationOpen ||
          maskInstanceDeleteConfirmOpen
        }
      >
        <MaskConfirmDialogs
          videoToolConfirmation={{
            open: videoToolConfirmationOpen,
            settle: settleVideoToolConfirmation,
          }}
          emptyRegion={{
            open: maskPrimary.emptyConfirmationOpen,
            close: maskPrimary.closeEmptyConfirmation,
            confirm: maskPrimary.confirmEmptyRegion,
          }}
          instanceDelete={{
            open: maskInstanceDeleteConfirmOpen,
            setOpen: setMaskInstanceDeleteConfirmOpen,
            count: maskInstanceDeleteCount,
            confirm: confirmDestructiveMaskInstanceOperation,
          }}
        />
      </AfterFirstOpen>
      {!pendingDrawing?.creation && (
        <WorkbenchOverlays
          pendingDrawing={pendingDrawing}
          editingClass={editingClass}
          samPendingGeom={isVideoTask ? videoSamPendingGeom : samPendingGeom}
          samPendingAnchor={isVideoTask ? (videoSamPendingAccept?.anchor ?? null) : null}
          samDefaultClass={isVideoTask ? videoSamDefaultClass : samDefaultClass}
          batchChanging={batchChanging}
          batchChangeTarget={batchChangeTarget}
          imageOverlayEnabled={stageKind === "image"}
          stageGeom={stageGeom}
          imageViewport={imageViewport}
          classes={classes}
          editingClassClasses={editingClassClasses}
          batchChangeClasses={
            batchChangeToolUnitId
              ? classesForUnit(currentProject?.tool_bindings, batchChangeToolUnitId as ToolUnitId)
              : classes
          }
          recentClasses={recentClasses}
          activeClass={activeClass}
          onPickPendingClass={handlePickPendingClassAny}
          onCancelPending={handleCancelPending}
          onCommitChangeClass={handleCommitChangeClass}
          onChangeClassKeepOpen={handleChangeClassKeepOpen}
          changeClassAttrEditing={changeClassAttrEditing}
          onCancelChangeClass={handleCancelChangeClass}
          onSamCommitClass={isVideoTask ? handleVideoSamCommitClass : handleSamCommitClass}
          onSamCancelClass={isVideoTask ? handleVideoSamCancelClass : handleSamCancelClass}
          onCommitBatchChangeClass={handleCommitBatchChangeClass}
          onCancelBatchChange={handleCancelBatchChange}
        />
      )}
      {pendingDrawing?.creation && stageKind === "image" && (
        <ManualCreationPopover
          key={pendingDrawing.creation.id}
          {...pendingDrawing.creation}
          className={pendingDrawing.creation.className || activeClass}
          anchor={{ left: Math.max(16, window.innerWidth / 2 - 130), top: 112 }}
          classes={classesForUnit(
            currentProject?.tool_bindings,
            pendingDrawing.creation.toolUnitId,
          )}
          recent={recentClasses}
          schema={attributeSchemaForUnit(
            currentProject?.tool_bindings,
            pendingDrawing.creation.toolUnitId,
          )}
          onPickClass={handlePickPendingClass}
          onChangeAttributes={(next) =>
            imageActions.changeManualAttributes(pendingDrawing.creation!.id, next)
          }
          onSubmit={imageActions.submitManualDrawing}
          onCancel={imageActions.cancelManualDrawing}
          onOutside={continuousCreation ? undefined : () => handlePickPendingClass(UNKNOWN_CLASS)}
        />
      )}
    </>
  );
}
