import type { ComponentProps, MutableRefObject, ReactNode, RefObject } from "react";
import {
  cameraTrackIconId,
  isWorkbenchToolIconId,
  StaticToolIcon,
} from "@/components/ui/WorkbenchToolIcon";
import { Icon } from "@/components/ui/Icon";
import type { AnnotationResponse, TaskResponse } from "@/types";
import type { ProjectResponse } from "@/api/projects";
import type { AnnotationCommentAnchor } from "@/api/comments";
import type { MaskQcIssue } from "@/api/maskQc";
import { ANNOTATION_GUIDE_UI_ENABLED } from "@/config/featureFlags";
import { annotationGuideVersion } from "@/utils/annotationGuide";
import type { WorkbenchWorkspaceCommands } from "../../layout/workbenchPanelRegistry";
import type { WorkbenchModeState } from "../../modes/types";
import type { WorkbenchLayout } from "../../shell/WorkbenchLayout";
import type { WorkbenchCursorStore } from "../workbenchCursorStore";
import type { SelectedAnnotationCardProps } from "../../shell/SelectedAnnotationCard";
import { WorkbenchStageOverlays } from "../../shell/WorkbenchStageOverlays";
import { VideoTrackQualitySidebar } from "../../sidebar/VideoTrackQualitySidebar";
import type { VideoStageControls } from "../../stage/videoStageControls";
import type { TrackFilter } from "../../stage/VideoTrackPanel";
import type { VideoTimelineChapterControls } from "../../stage/videoTimelineTypes";
import { TOOL_REGISTRY } from "../../stage/tools";
import { videoToolMeta } from "../../shell/ToolDock";
import { SceneTracksSection } from "../../shell/SceneTracksSection";
import type {
  TrackWorkbenchOpenRequest,
  TrackWorkbenchRequest,
} from "../../shell/TrackWorkbenchPanel";
import type { ThreeDSelectionCardModel } from "../../shell/selectionCard/ThreeDSelectionCardContent";
import type { SceneHeaderContext } from "../../playback/playbackDockModel";
import type { SceneTimelineSnapshot } from "../../playback/sceneTrackContext";
import type { LidarToolScopes } from "../../stage/lidarToolUnits";
import type {
  MultimodalWorkbenchBridge,
  ThreeDHistoryBridge,
  ThreeDTrackActionsBridge,
} from "../../stages/three-d/ThreeDWorkbench";
import { getMultimodalCameraRole } from "../useWorkbenchState";
import { partitionMultimodalAnnotations } from "../../stages/three-d/multimodalAnnotations";
import type { ThreeDViewportStatusProps } from "../../stages/three-d/ThreeDViewportStatus";
import { toolUnitForGeometryType } from "../../stage/tools/toolUnits";
import type { ToolUnitId } from "@/constants/toolUnits";
import type { StageKind } from "../../stages/types";
import type { useImageAnnotationActions } from "../../stages/image/useImageAnnotationActions";
import type { useVideoAnnotationActions } from "../../stages/video/useVideoAnnotationActions";
import { useActiveIssueStore } from "../useActiveIssueStore";
import { attributeSchemaForUnit } from "../useToolBindings";
import type { useWorkbenchState } from "../useWorkbenchState";
import type { useDiscussionDraftStore } from "../DiscussionDraftProvider";
import type { useWorkbenchAiRequest } from "../useWorkbenchAiRequest";
import type {
  useMaskQcReview,
  MaskQcLocalAiCandidate,
  MaskQcTrackerCandidate,
} from "../useMaskQcReview";
import type { useWorkbenchOfflineQueue } from "../useWorkbenchOfflineQueue";
import type { useAnnotationHistory } from "../useAnnotationHistory";
import type { useMaskEditorSession } from "../useMaskEditorSession";
import type { useMaskMutationWorkflows } from "../useMaskMutationWorkflows";
import type { useIssuePins } from "../useIssuePins";
import type { buildWorkbenchDialogProps } from "./buildWorkbenchDialogProps";
import type { useWorkbenchAiExecution, useWorkbenchAiRouting } from "./useWorkbenchAiRouting";
import type { useWorkbenchClassCreation } from "./useWorkbenchClassCreation";
import type { useWorkbenchDiscussionAndPet } from "./useWorkbenchDiscussionAndPet";
import type { useWorkbenchInteractiveAi } from "./useWorkbenchInteractiveAi";
import type { useWorkbenchMaskAndVideoSam } from "./useWorkbenchMaskAndVideoSam";
import type { useWorkbenchSelectionAndContinuous } from "./useWorkbenchSelectionAndContinuous";
import type { useWorkbenchVideoDomain } from "./useWorkbenchVideoDomain";
import type { useWorkbenchWorkspaceUi } from "./useWorkbenchWorkspaceUi";
import type { WorkbenchPluginBridgeState } from "../useWorkbenchPluginBridge";
import { pluginPanelKey } from "@/api/pluginUi";
import { formatPluginPanelTabLabel } from "../../shell/PluginInspectorHostPanel";

type WorkbenchLayoutReady = Omit<ComponentProps<typeof WorkbenchLayout>, "videoTracker">;
type WorkbenchStoreState = ReturnType<typeof useWorkbenchState>;

export interface BuildWorkbenchLayoutPropsParams {
  mode: "annotate" | "review";
  isPersonal?: boolean;
  stageKind: StageKind;
  isVideoTask: boolean;
  projectId: string | undefined;
  projectName: string;
  projectDisplayId: string;
  currentProject: ProjectResponse | undefined;
  task: TaskResponse;
  taskId: string | undefined;
  sidePanelTaskId?: string | undefined;
  taskIdx: number;
  tasks: TaskResponse[];
  tasksTotal: number;
  isTaskListLoading: boolean;
  hasNextPage: boolean | undefined;
  isFetchingNextPage: boolean;
  fetchNextPage: () => void;
  selectTask: (taskId: string) => void;
  activeBatches: ComponentProps<typeof WorkbenchLayout>["taskQueue"]["batches"];
  selectedBatchId: string | null;
  handleSelectBatch: (batchId: string | null) => void;
  isOwner: boolean;
  navigate: (to: string) => void;
  meUserId: string | undefined;
  s: WorkbenchStoreState;
  workspaceCommands: RefObject<WorkbenchWorkspaceCommands | null>;
  videoDomain: ReturnType<typeof useWorkbenchVideoDomain>;
  aiRouting: ReturnType<typeof useWorkbenchAiRouting>;
  interactiveAi: ReturnType<typeof useWorkbenchInteractiveAi>;
  aiExecution: ReturnType<typeof useWorkbenchAiExecution>;
  maskDomain: ReturnType<typeof useWorkbenchMaskAndVideoSam>;
  discussionAndPet: ReturnType<typeof useWorkbenchDiscussionAndPet>;
  workspaceUi: ReturnType<typeof useWorkbenchWorkspaceUi>;
  selectionAndContinuous: ReturnType<typeof useWorkbenchSelectionAndContinuous>;
  classCreation?: ReturnType<typeof useWorkbenchClassCreation>;
  dialogProps: ReturnType<typeof buildWorkbenchDialogProps>;
  imageActions: ReturnType<typeof useImageAnnotationActions>;
  videoActions: ReturnType<typeof useVideoAnnotationActions>;
  maskMutations: ReturnType<typeof useMaskMutationWorkflows>;
  issuePins: ReturnType<typeof useIssuePins>;
  offlineQ: ReturnType<typeof useWorkbenchOfflineQueue>;
  classes: string[];
  classesConfig: ComponentProps<typeof WorkbenchLayout>["taskQueue"]["classesConfig"];
  editingClassClasses: string[];
  recentClasses: string[];
  toolView: {
    toolUnitId: ToolUnitId;
    attributeSchema: ComponentProps<typeof WorkbenchLayout>["inspector"]["attributeSchema"];
    keypointSchema: NonNullable<
      ComponentProps<typeof WorkbenchLayout>["stageHost"]["video"]
    >["keypointSchema"];
  };
  enabledToolUnits: Set<string> | null;
  isVideoToolEnabled: (tool: WorkbenchStoreState["videoTool"]) => boolean;
  imageMaskSizeDisabledReason: string | undefined;
  requestImageTool: ComponentProps<typeof WorkbenchLayout>["toolDock"]["onSetTool"];
  requestVideoTool: ComponentProps<typeof WorkbenchLayout>["toolDock"]["onSetVideoTool"];
  requestVideoToolScope: ComponentProps<typeof WorkbenchLayout>["toolDock"]["onSetVideoToolScope"];
  requestInteractivePreset: (backendId: string, modeId: string) => void;
  presetHotkeyLabels: Readonly<Record<string, string>>;
  videoToolConfirmationOpen: boolean;
  settleVideoToolConfirmation: (confirmed: boolean) => void;
  requestVideoSelection: ComponentProps<typeof WorkbenchLayout>["inspector"]["onSelectVideoObject"];
  contentBlockedReason: ComponentProps<typeof WorkbenchLayout>["banners"]["contentBlockedReason"];
  contentBlockedDetail: ComponentProps<typeof WorkbenchLayout>["banners"]["contentBlockedDetail"];
  contentBlockedPending?: boolean;
  retryWorkbenchImagePyramid: (() => Promise<void>) | undefined;
  lockError: string | null;
  lockConflict: ComponentProps<typeof WorkbenchLayout>["banners"]["lockConflict"];
  remainingMs: number | null;
  modeState: WorkbenchModeState;
  isLocked: boolean;
  isLockedForActions: boolean;
  scenePlaybackActive: boolean;
  setScenePlayback: (active: boolean) => void;
  sceneHeaderContext: SceneHeaderContext | null;
  onSceneContextChange: (ctx: SceneHeaderContext | null) => void;
  sceneTimelineSnapshot: SceneTimelineSnapshot | null;
  onSceneTimelineSnapshotChange: (snapshot: SceneTimelineSnapshot | null) => void;
  sceneTrackNumbers: ReadonlyMap<string, number>;
  lidarScopes: LidarToolScopes | null;
  activeSceneTemporalScope: WorkbenchStoreState["threeDTemporalScope"];
  onSetActiveSceneTemporalScope?: (scope: WorkbenchStoreState["threeDTemporalScope"]) => void;
  multimodalSurface?: "3d" | "camera-2d";
  hasEnabledCamera2DUnits?: boolean;
  onOpenProjectToolSettings?: () => void;
  onMultimodalCameraRolesChange?: (roles: string[]) => void;
  multimodalBridge?: MultimodalWorkbenchBridge | null;
  onMultimodalBridgeChange?: (bridge: MultimodalWorkbenchBridge | null) => void;
  allVisibleTaskAnnotations?: AnnotationResponse[];
  inspectorUserBoxes?: NonNullable<
    ComponentProps<typeof WorkbenchLayout>["stageHost"]["image"]
  >["userBoxes"];
  recordRecentClass?: (cls: string) => void;
  activeStickySceneTrack: WorkbenchStoreState["stickySceneTrack"];
  onDetachStickySceneTrack: () => void;
  sceneQueueContext: {
    sceneName: string | null;
    frameCount: number;
    frameIndexByTaskId: ReadonlyMap<string, number>;
  } | null;
  onImagePlaybackToggleChange: (toggle: (() => void) | null) => void;
  threeDHistoryBridge: ThreeDHistoryBridge | null;
  onThreeDHistoryBridgeChange: (bridge: ThreeDHistoryBridge | null) => void;
  threeDTrackActionsBridge: ThreeDTrackActionsBridge | null;
  onThreeDTrackActionsBridgeChange: (bridge: ThreeDTrackActionsBridge | null) => void;
  onThreeDSelectionCardChange: (model: ThreeDSelectionCardModel | null) => void;
  threeDViewportStatus: ThreeDViewportStatusProps | null;
  onThreeDViewportStatusChange: (status: ThreeDViewportStatusProps | null) => void;
  trackWorkbenchRequest: TrackWorkbenchRequest | null;
  onOpenTrackWorkbench: (request?: TrackWorkbenchOpenRequest) => void;
  scenePropagationPending: boolean;
  pendingWorkbenchWrites: number;
  pendingAnnotationWrites: number;
  sceneWriteBlocked: boolean;
  submitBlockedReason: string | null;
  isSubmittingTask: boolean;
  currentBatchStatus: string | undefined;
  onBack: () => void;
  setShowHotkeys: (open: boolean) => void;
  showHotkeys: boolean;
  setWorkbenchSettingsOpen: (open: boolean) => void;
  workbenchSettingsOpen: boolean;
  navigateTask: (dir: "prev" | "next") => void;
  handleSubmitTask: () => void;
  navigateFromNotification: ComponentProps<
    typeof WorkbenchLayout
  >["topbar"]["onNotificationNavigate"];
  maskEditor: ReturnType<typeof useMaskEditorSession>;
  hasPendingMaskDraft: boolean;
  maskQcReview: ReturnType<typeof useMaskQcReview>;
  maskQcAiCandidateRef: MutableRefObject<MaskQcLocalAiCandidate | null>;
  getMaskQcTrackerCandidates: (issue: MaskQcIssue, targetFrame: number) => MaskQcTrackerCandidate[];
  maskCompareInteractionBlocked: boolean;
  annotationsData: AnnotationResponse[] | undefined;
  visibleAnnotationsData: AnnotationResponse[];
  annotationsRef: MutableRefObject<AnnotationResponse[]>;
  fitTick: number;
  setFitTick: NonNullable<
    ComponentProps<typeof WorkbenchLayout>["stageHost"]["image"]
  >["setFitTick"];
  setCursor: (cursor: { x: number; y: number } | null) => void;
  cursorStore: WorkbenchCursorStore;
  crossFramePropagate: ComponentProps<
    typeof WorkbenchLayout
  >["stageHost"]["common"]["onCrossFramePropagate"];
  crossFramePropagateBatch: ComponentProps<
    typeof WorkbenchLayout
  >["stageHost"]["common"]["onCrossFramePropagateBatch"];
  crossFramePropagateToTask: ComponentProps<
    typeof WorkbenchLayout
  >["stageHost"]["common"]["onCrossFramePropagateToTask"];
  crossFrameInterpolate: ComponentProps<
    typeof WorkbenchLayout
  >["stageHost"]["common"]["onCrossFrameInterpolate"];
  navigateScenePreview: ComponentProps<
    typeof WorkbenchLayout
  >["stageHost"]["common"]["onNavigateSceneFrame"];
  videoControlsRef: RefObject<VideoStageControls | null>;
  videoTimelineChapterControls: VideoTimelineChapterControls | undefined;
  spacePan: boolean;
  markSpacePanDrag: () => void;
  rasterResources: NonNullable<
    ComponentProps<typeof WorkbenchLayout>["stageHost"]["image"]
  >["resourceCoordinator"];
  imageAnnotationMaskRecords: NonNullable<
    ComponentProps<typeof WorkbenchLayout>["stageHost"]["image"]
  >["rasterMaskRecords"];
  imagePredictionMaskRecords: NonNullable<
    ComponentProps<typeof WorkbenchLayout>["stageHost"]["image"]
  >["predictionRasterMaskRecords"];
  imageRasterMasksStatusById: NonNullable<
    ComponentProps<typeof WorkbenchLayout>["stageHost"]["image"]
  >["rasterMaskStatusById"];
  imageRasterMasksRetry: NonNullable<
    ComponentProps<typeof WorkbenchLayout>["stageHost"]["image"]
  >["onRetryRasterMask"];
  fileUrl: string | null;
  workbenchImageSource: NonNullable<
    ComponentProps<typeof WorkbenchLayout>["stageHost"]["image"]
  >["imageSource"];
  onDisplayedImageChange?: (identity: string | null) => void;
  workbenchImagePreview: string | null;
  imageMediaKey: string | null;
  blurhash: string | null;
  imageWidth: number | null;
  imageHeight: number | null;
  thumbnailUrl: string | null;
  nudgeMap: NonNullable<ComponentProps<typeof WorkbenchLayout>["stageHost"]["image"]>["nudgeMap"];
  pendingGeomMap: NonNullable<
    ComponentProps<typeof WorkbenchLayout>["stageHost"]["image"]
  >["pendingGeomMap"];
  userBoxes: NonNullable<ComponentProps<typeof WorkbenchLayout>["stageHost"]["image"]>["userBoxes"];
  imageViewport: NonNullable<
    ComponentProps<typeof WorkbenchLayout>["stageHost"]["image"]
  >["imageViewport"];
  secondaryBarHidden: boolean;
  setSecondaryBarHidden: (hidden: boolean) => void;
  canUseSecondaryInference: boolean;
  canConfigureSecondaryInference: boolean;
  handleSetExemplarOutputMode: (mode: WorkbenchStoreState["exemplarOutputMode"]) => void;
  handleFillAttribute: ComponentProps<typeof WorkbenchLayout>["inspector"]["onFillAttribute"];
  handleEnsureAttributeFields: (
    fields: Parameters<
      NonNullable<ComponentProps<typeof WorkbenchStageOverlays>["handleEnsureAttributeFields"]>
    >[0],
  ) => Promise<void>;
  projectAttributeKeys: Set<string>;
  handleCommitPolygonSlice: NonNullable<
    ComponentProps<typeof WorkbenchLayout>["stageHost"]["image"]
  >["onCommitPolygonSlice"];
  setStageGeom: NonNullable<
    ComponentProps<typeof WorkbenchLayout>["stageHost"]["image"]
  >["onStageGeometry"];
  stageGeom: NonNullable<
    ComponentProps<typeof WorkbenchLayout>["stageHost"]["editors"]
  >["stageGeom"];
  hoveredCommentShapes:
    | NonNullable<
        ComponentProps<typeof WorkbenchLayout>["stageHost"]["editors"]
      >["historicalShapes"]
    | null;
  history: ReturnType<typeof useAnnotationHistory>;
  issueNavigation: ReturnType<typeof useIssuePins>["issueNavigation"];
  onSeekIssueFrame: NonNullable<
    ComponentProps<typeof WorkbenchLayout>["stageHost"]["editors"]
  >["onSeekIssueFrame"];
  preannotationProgress: ComponentProps<
    typeof WorkbenchLayout
  >["statusBar"]["preannotationProgress"];
  preannotationConn: ComponentProps<typeof WorkbenchLayout>["statusBar"]["preannotationConn"];
  preannotationRetries: number;
  avgMs: number | null;
  remainingTaskCount: number;
  saveState: ComponentProps<typeof WorkbenchLayout>["statusBar"]["saveState"];
  orphanAnnotationIds: Set<string>;
  imageMaskPersistenceMode: "native" | "legacy" | "blocked";
  selectedAnnotationForPanel: AnnotationResponse | null;
  handleUpdateAttributes: ComponentProps<typeof WorkbenchLayout>["inspector"]["onUpdateAttributes"];
  onBulkUpdateAttributes: (ids: string[], patch: Record<string, unknown>) => void;
  hasMorePredictions: boolean;
  isFetchingMorePredictions: boolean;
  onFetchMorePredictions: () => void;
  renderVideoTrackSidebar: (
    frameFilter: TrackFilter,
    view?: "roster" | "card" | "panel",
  ) => ReactNode;
  selectionCard: SelectedAnnotationCardProps | null;
  aiRequest: ReturnType<typeof useWorkbenchAiRequest>;
  aiRunning: boolean;
  taskAiMeta: { totalCost: number; avgMs: number | null; count: number };
  hideOrphanAnnotations: boolean;
  setHideOrphanAnnotations: (updater: (value: boolean) => boolean) => void;
  conflictOpen: boolean;
  handleConflictReload: () => void;
  handleConflictOverwrite: () => void;
  setConflictOpen: (open: boolean) => void;
  discussionDraftStore: ReturnType<typeof useDiscussionDraftStore>;
  videoCommentAnchor: AnnotationCommentAnchor | null;
  pluginBridge: WorkbenchPluginBridgeState;
  onPluginPanelVisibilityChange: (visible: boolean) => void;
  detachedPluginPanelKeys: readonly string[];
  availablePluginPanelKeys: readonly string[];
}

const SIDEBAR_MIN_PX = 180;
const SIDEBAR_MAX_PX = 600;
const SIDEBAR_RESET_PX = 240;
const noopResize = () => undefined;

export function buildWorkbenchLayoutProps(
  params: BuildWorkbenchLayoutPropsParams,
): WorkbenchLayoutReady {
  const {
    mode,
    isPersonal = false,
    stageKind,
    isVideoTask,
    projectId,
    projectName,
    projectDisplayId,
    currentProject,
    task,
    taskId,
    sidePanelTaskId,
    taskIdx,
    tasks,
    tasksTotal,
    isTaskListLoading,
    hasNextPage,
    isFetchingNextPage,
    fetchNextPage,
    selectTask,
    activeBatches,
    selectedBatchId,
    handleSelectBatch,
    isOwner,
    navigate,
    meUserId,
    s,
    workspaceCommands,
    videoDomain,
    aiRouting,
    interactiveAi,
    aiExecution,
    maskDomain,
    discussionAndPet,
    workspaceUi,
    selectionAndContinuous,
    classCreation,
    dialogProps,
    imageActions,
    videoActions,
    maskMutations,
    issuePins,
    offlineQ,
    classes,
    classesConfig,
    editingClassClasses,
    recentClasses,
    toolView,
    enabledToolUnits,
    isVideoToolEnabled,
    imageMaskSizeDisabledReason,
    requestImageTool,
    requestVideoTool,
    requestVideoToolScope,
    requestInteractivePreset,
    presetHotkeyLabels,
    videoToolConfirmationOpen,
    settleVideoToolConfirmation,
    requestVideoSelection,
    contentBlockedReason,
    contentBlockedDetail,
    contentBlockedPending,
    retryWorkbenchImagePyramid,
    lockError,
    lockConflict,
    remainingMs,
    modeState,
    isLocked,
    isLockedForActions,
    scenePlaybackActive,
    setScenePlayback,
    sceneHeaderContext,
    onSceneContextChange,
    sceneTimelineSnapshot,
    onSceneTimelineSnapshotChange,
    sceneTrackNumbers,
    lidarScopes,
    activeSceneTemporalScope,
    onSetActiveSceneTemporalScope,
    multimodalSurface,
    hasEnabledCamera2DUnits = true,
    onOpenProjectToolSettings,
    onMultimodalCameraRolesChange,
    multimodalBridge,
    onMultimodalBridgeChange,
    allVisibleTaskAnnotations,
    inspectorUserBoxes,
    recordRecentClass,
    activeStickySceneTrack,
    onDetachStickySceneTrack,
    sceneQueueContext,
    onImagePlaybackToggleChange,
    threeDHistoryBridge,
    onThreeDHistoryBridgeChange,
    threeDTrackActionsBridge,
    onThreeDTrackActionsBridgeChange,
    onThreeDSelectionCardChange,
    threeDViewportStatus,
    onThreeDViewportStatusChange,
    trackWorkbenchRequest,
    onOpenTrackWorkbench,
    scenePropagationPending,
    pendingWorkbenchWrites,
    pendingAnnotationWrites,
    sceneWriteBlocked,
    submitBlockedReason,
    isSubmittingTask,
    currentBatchStatus,
    onBack,
    setShowHotkeys,
    showHotkeys,
    setWorkbenchSettingsOpen,
    workbenchSettingsOpen,
    navigateTask,
    handleSubmitTask,
    navigateFromNotification,
    maskEditor,
    hasPendingMaskDraft,
    maskQcReview,
    maskQcAiCandidateRef,
    getMaskQcTrackerCandidates,
    maskCompareInteractionBlocked,
    annotationsData,
    visibleAnnotationsData,
    annotationsRef,
    fitTick,
    setFitTick,
    setCursor,
    cursorStore,
    crossFramePropagate,
    crossFramePropagateBatch,
    crossFramePropagateToTask,
    crossFrameInterpolate,
    navigateScenePreview,
    videoControlsRef,
    videoTimelineChapterControls,
    spacePan,
    markSpacePanDrag,
    rasterResources,
    imageAnnotationMaskRecords,
    imagePredictionMaskRecords,
    imageRasterMasksStatusById,
    imageRasterMasksRetry,
    fileUrl,
    workbenchImageSource,
    onDisplayedImageChange,
    workbenchImagePreview,
    imageMediaKey,
    blurhash,
    imageWidth,
    imageHeight,
    thumbnailUrl,
    nudgeMap,
    pendingGeomMap,
    userBoxes,
    imageViewport,
    secondaryBarHidden,
    setSecondaryBarHidden,
    canUseSecondaryInference,
    canConfigureSecondaryInference,
    handleSetExemplarOutputMode,
    handleFillAttribute,
    handleEnsureAttributeFields,
    projectAttributeKeys,
    handleCommitPolygonSlice,
    setStageGeom,
    stageGeom,
    hoveredCommentShapes,
    history,
    issueNavigation,
    onSeekIssueFrame,
    preannotationProgress,
    preannotationConn,
    preannotationRetries,
    avgMs,
    remainingTaskCount,
    saveState,
    orphanAnnotationIds,
    imageMaskPersistenceMode,
    selectedAnnotationForPanel,
    handleUpdateAttributes,
    onBulkUpdateAttributes,
    hasMorePredictions,
    isFetchingMorePredictions,
    onFetchMorePredictions,
    renderVideoTrackSidebar,
    selectionCard,
    aiRequest,
    aiRunning,
    taskAiMeta,
    hideOrphanAnnotations,
    setHideOrphanAnnotations,
    conflictOpen,
    handleConflictReload,
    handleConflictOverwrite,
    setConflictOpen,
    discussionDraftStore,
    videoCommentAnchor,
    pluginBridge,
    onPluginPanelVisibilityChange,
    detachedPluginPanelKeys,
    availablePluginPanelKeys,
  } = params;

  const { topbarActions } = modeState;
  const { continuousCreation } = selectionAndContinuous;
  const { seedCollection } = videoDomain;
  const paletteTool = stageKind === "video" ? s.videoTool : s.tool;
  const paletteMeta = stageKind === "video" ? videoToolMeta(s.videoTool) : TOOL_REGISTRY[s.tool];
  const threeDPalette = stageKind === "3d" && multimodalSurface !== "camera-2d";
  const cameraTrackIcon =
    multimodalSurface === "camera-2d" && lidarScopes?.camera === "track" && mode !== "review"
      ? cameraTrackIconId(s.tool)
      : null;
  const threeDIcon =
    s.threeDTool === "point-mask"
      ? "3d-point-mask"
      : s.threeDTool === "measure"
        ? "3d-measure"
        : lidarScopes?.threeD === "track"
          ? "3d-box-track"
          : "3d-box";

  const proposal = pluginBridge.pendingProposal;
  const maskProposal =
    proposal?.bundle.kind === "propose_candidates"
      ? proposal.bundle.candidates.find(
          (candidate) => candidate.geometry.type === "native_mask_ref",
        )
      : undefined;
  const samMaskRecords =
    maskProposal && !proposal?.selectedCandidateIds.includes(maskProposal.id)
      ? []
      : interactiveAi.samMaskCandidates.records;

  const sharedPluginAvailable = availablePluginPanelKeys.some(
    (key) => !detachedPluginPanelKeys.includes(key),
  );
  const imageAnalysisOpen =
    (workspaceUi.workspaceState.pluginPanelVisible && !!pluginBridge.imageAnalysisState) ||
    (detachedPluginPanelKeys.length > 0 &&
      pluginBridge.availablePanels.some(
        (panel) => panel.image_analysis && detachedPluginPanelKeys.includes(pluginPanelKey(panel)),
      ));

  return {
    workspace: {
      context: `${mode}:${stageKind}`,
      trackWorkbenchAvailable: stageKind !== "3d" || !!currentProject?.scene_mode,
      pluginPanelAvailable: sharedPluginAvailable,
      availablePluginPanelKeys,
      resolveDetachedPluginTitle: (key: string) => {
        if (!availablePluginPanelKeys.includes(key)) return "插件面板";
        const matched = pluginBridge.availablePanels.find((p) => pluginPanelKey(p) === key);
        return matched
          ? formatPluginPanelTabLabel(matched, pluginBridge.availablePanels)
          : "插件面板";
      },
      legacy: {
        layout: { ...s.workbenchLayout, leftOpen: s.leftOpen, rightOpen: s.rightOpen },
        common: s.workbenchConfig.common,
      },
      commandsRef: workspaceCommands,
      onStateChange: workspaceUi.setWorkspaceState,
    },
    taskQueue: {
      open: workspaceUi.leftOpen,
      isPersonal,
      classes,
      classesConfig: stageKind === "3d" ? classesConfig : currentProject?.classes_config,
      toolLabel: !threeDPalette
        ? paletteMeta.label
        : s.threeDTool === "point-mask"
          ? "点云分割"
          : s.threeDTool === "measure"
            ? "测量"
            : lidarScopes?.threeD === "track"
              ? "3D 框轨迹"
              : "3D 框",
      toolIcon: threeDPalette ? (
        <StaticToolIcon id={threeDIcon} />
      ) : cameraTrackIcon ? (
        <StaticToolIcon id={cameraTrackIcon} group="track" />
      ) : isWorkbenchToolIconId(paletteTool) ? (
        <StaticToolIcon id={paletteTool} />
      ) : (
        <Icon name={paletteMeta.icon} size={14} />
      ),
      emptyClassesBanner:
        stageKind === "3d" && multimodalSurface === "camera-2d" && !hasEnabledCamera2DUnits ? (
          <div
            data-testid="camera-2d-class-palette-empty"
            className="flex flex-col gap-2 py-2 text-xs text-muted-foreground"
          >
            <span>当前点云项目尚未启用 2D 相机矢量工具单位，请先启用并配置类别。</span>
            {onOpenProjectToolSettings && projectId && (
              <button
                type="button"
                onClick={onOpenProjectToolSettings}
                className="inline-flex h-(--sc-ctrl-h-xs) w-fit items-center rounded-sm border border-border bg-background px-2 text-xs leading-none font-medium text-foreground transition-colors hover:bg-hover"
              >
                前往项目设置启用
              </button>
            )}
          </div>
        ) : undefined,
      activeClass: continuousCreation ? continuousCreation.className : s.activeClass,
      recentClasses,
      tasks,
      isTaskListLoading,
      taskId,
      taskIdx,
      hasNextPage,
      isFetchingNextPage,
      onFetchNextPage: fetchNextPage,
      onSelectTask: selectTask,
      batches: activeBatches,
      selectedBatchId,
      onSelectBatch: handleSelectBatch,
      totalCount: tasksTotal,
      isOwner,
      canCreateClass: classCreation?.canCreateClass,
      onCreateClass: classCreation?.openCreateClassModal,
      onGoToBatchSettings: () => {
        if (projectId) navigate(`/projects/${projectId}/settings/batches`);
      },
      sceneQueueContext,
      width: workspaceUi.leftPx,
      onResize: noopResize,
      widthMin: SIDEBAR_MIN_PX,
      widthMax: SIDEBAR_MAX_PX,
      widthResetTo: SIDEBAR_RESET_PX,
      classPickable:
        (stageKind === "3d" && !isLocked) ||
        (Boolean(continuousCreation) && selectionAndContinuous.continuousCreationAllowed),
      onPickClass: continuousCreation
        ? selectionAndContinuous.pickContinuousClass
        : s.setActiveClass,
    },
    toolDock: {
      tool: s.tool,
      onSetTool: requestImageTool,
      videoTool: s.videoTool,
      onSetVideoTool: requestVideoTool,
      videoToolScope: s.videoToolScope,
      onSetVideoToolScope: requestVideoToolScope,
      isPromptSupported: aiRouting.routing.isPromptSupported,
      toolHotkeys: workspaceUi.toolHotkeyHints,
      toolDisabledReasons: {
        mask: imageMaskSizeDisabledReason,
        keypoint:
          stageKind === "3d" &&
          multimodalSurface === "camera-2d" &&
          (currentProject?.tool_bindings?.keypoint?.keypoint_schema?.nodes?.length ?? 0) <= 0
            ? "请先在项目设置中配置关键点骨骼"
            : undefined,
        "smart-point":
          interactiveAi.selectedMaskPromptSource != null
            ? interactiveAi.maskRefinementToolDisabledReason("point")
            : undefined,
        "smart-box":
          interactiveAi.selectedMaskPromptSource != null
            ? interactiveAi.maskRefinementToolDisabledReason("interactive_box")
            : undefined,
        "smart-scribble":
          interactiveAi.selectedMaskPromptSource == null
            ? "请先选中一个已保存、未锁定的原生 Mask"
            : interactiveAi.maskRefinementToolDisabledReason("scribble"),
      },
      capabilitiesLoading: aiRouting.routing.isLoading,
      reviewMode: mode === "review",
      videoMode: isVideoTask,
      enabledToolUnits:
        lidarScopes && multimodalSurface === "camera-2d"
          ? lidarScopes.cameraUnits
          : enabledToolUnits,
      aiInteractiveEnabled: currentProject?.ai_interactive_enabled,
      isVideoToolEnabled,
      videoKeypointNodeCount:
        currentProject?.tool_bindings?.keypoint?.keypoint_schema?.nodes?.length ?? 0,
      threeDMode: stageKind === "3d",
      multimodalSurface: stageKind === "3d" ? (multimodalSurface ?? "3d") : undefined,
      threeDTool: s.threeDTool,
      onSetThreeDTool: s.setThreeDTool,
      sceneMode: lidarScopes
        ? Boolean(onSetActiveSceneTemporalScope) || activeSceneTemporalScope === "track"
        : Boolean(sceneHeaderContext || sceneTimelineSnapshot),
      sceneTemporalScope: activeSceneTemporalScope,
      onSetSceneTemporalScope: onSetActiveSceneTemporalScope,
      interactivePresets: interactiveAi.eligiblePresets,
      activeInteractivePreset: interactiveAi.activePreset,
      presetHotkeys: presetHotkeyLabels,
      onSelectInteractivePreset: requestInteractivePreset,
      onExitInteractivePreset: () => interactiveAi.exitPreset({ silent: true }),
    },
    banners: {
      mode,
      isPersonal,
      task,
      contentBlockedReason,
      contentBlockedDetail,
      contentBlockedPending,
      onRetryContent: retryWorkbenchImagePyramid,
      lockError,
      lockConflict,
      modeBanner: modeState.banners,
      acceptRejection: modeState.acceptRejection,
    },
    topbar: {
      projectName,
      projectDisplayId,
      task,
      taskIdx,
      taskTotal: tasks.length,
      aiRunning,
      batchStatus: currentBatchStatus,
      isSubmitting: isSubmittingTask,
      submitDisabled:
        sceneWriteBlocked ||
        Boolean(contentBlockedReason) ||
        (!isPersonal && !!submitBlockedReason),
      confThreshold: s.confThreshold,
      onShowHotkeys: () => setShowHotkeys(true),
      onBack,
      onToggleSide: workspaceUi.toggleWorkspaceSide,
      onRunAi: stageKind === "3d" ? undefined : dialogProps.toggleAiPopover,
      aiOpen: workspaceUi.workspaceState.aiTaskVisible,
      aiDisabled: dialogProps.aiEntryDisabled,
      aiDisabledReason: aiRouting.aiUnavailableReason,
      isVideoTask,
      isSceneTask: Boolean(sceneHeaderContext),
      sceneContext: sceneHeaderContext,
      onToggleTracker: isVideoTask ? seedCollection.toggleDialog : undefined,
      trackerOpen: workspaceUi.workspaceState.videoTrackerVisible,
      trackerRunning: Boolean(seedCollection.trackingJobId),
      trackerDisabled: dialogProps.trackerEntryDisabled,
      trackerDisabledReason: aiRouting.trackerUnavailableReason,
      onTogglePluginPanel: sharedPluginAvailable
        ? () => workspaceCommands.current?.toggle("plugin-panel")
        : undefined,
      pluginPanelOpen: workspaceUi.workspaceState.pluginPanelVisible,
      onPrev: () => navigateTask("prev"),
      onNext: () => navigateTask("next"),
      onSubmit: sceneWriteBlocked
        ? handleSubmitTask
        : videoDomain.videoCollaborationEnabled
          ? videoDomain.submitActiveVideoSegment
          : (topbarActions.onSubmit ?? handleSubmitTask),
      onSmartNextOpen: topbarActions.onSmartNextOpen,
      onSmartNextUncertain: topbarActions.onSmartNextUncertain,
      onOpenWorkbenchSettings: () => {
        videoControlsRef.current?.pausePlayback({ snapToGrid: false });
        setWorkbenchSettingsOpen(true);
      },
      canWithdraw: !scenePlaybackActive && topbarActions.canWithdraw,
      canReopen: !scenePlaybackActive && topbarActions.canReopen,
      isWithdrawing: topbarActions.isWithdrawing,
      isReopening: topbarActions.isReopening,
      onWithdraw: topbarActions.onWithdraw,
      onReopen: topbarActions.onReopen,
      isSkipping: topbarActions.isSkipping,
      onSkip: scenePlaybackActive ? undefined : topbarActions.onSkip,
      mode,
      onApprove: scenePlaybackActive ? undefined : topbarActions.onApprove,
      onReject: scenePlaybackActive ? undefined : topbarActions.onReject,
      isApproving: topbarActions.isApproving,
      isRejecting: topbarActions.isRejecting,
      reviewInfoSlot: topbarActions.reviewInfoSlot,
      canUndo:
        stageKind === "3d"
          ? (threeDHistoryBridge?.canUndo ?? false)
          : interactiveAi.maskToolActive
            ? maskEditor.canUndo
            : history.canUndo,
      canRedo:
        stageKind === "3d"
          ? (threeDHistoryBridge?.canRedo ?? false)
          : interactiveAi.maskToolActive
            ? maskEditor.canRedo
            : history.canRedo,
      onUndo:
        stageKind === "3d"
          ? threeDHistoryBridge?.undo
          : () => {
              if (interactiveAi.maskToolActive && maskEditor.canUndo) {
                maskEditor.undo();
                return;
              }
              void history.undo();
            },
      onRedo:
        stageKind === "3d"
          ? threeDHistoryBridge?.redo
          : () => {
              if (interactiveAi.maskToolActive && maskEditor.canRedo) {
                maskEditor.redo();
                return;
              }
              void history.redo();
            },
      videoSegments:
        videoDomain.videoCollaborationEnabled && mode === "annotate"
          ? videoDomain.videoSegmentsQuery.data?.segments
          : undefined,
      activeVideoSegmentId: videoDomain.activeVideoSegmentId,
      onSelectVideoSegment:
        videoDomain.videoCollaborationEnabled && mode === "annotate"
          ? (segmentId) => void videoDomain.switchVideoSegment(segmentId)
          : undefined,
      submitLabel: isPersonal
        ? "完成"
        : videoDomain.videoCollaborationEnabled
          ? "提交分段"
          : undefined,
      isPersonal,
      onNotificationNavigate: navigateFromNotification,
    },
    stageHost: {
      common: {
        stageKind,
        pluginCandidates: pluginBridge.previewCandidates,
        pluginHeatmaps: pluginBridge.activeHeatmaps,
        maskCompareStore: maskQcReview.store,
        taskId: taskId ?? null,
        readOnly: isLockedForActions || (!!continuousCreation && !continuousCreation.className),
        activeClass: continuousCreation ? continuousCreation.className : s.activeClass,
        selectedId: s.selectedId,
        selectedIds: s.selectedIds,
        annotations: visibleAnnotationsData,
        pendingDrawing: s.pendingDrawing,
        fitTick,
        onSelectBox: selectionAndContinuous.handleSelectBox,
        onCursorMove: setCursor,
        onDeleteUserBox: selectionAndContinuous.handleDeleteBox,
        onChangeUserBoxClass: imageActions.handleStartChangeClass,
        threeDTool: s.threeDTool,
        onSetThreeDTool: s.setThreeDTool,
        sceneTemporalScope: lidarScopes?.threeD ?? activeSceneTemporalScope,
        activeStickySceneTrack,
        onDetachStickySceneTrack,
        onCrossFramePropagate: crossFramePropagate,
        onCrossFramePropagateBatch: crossFramePropagateBatch,
        onCrossFramePropagateToTask: crossFramePropagateToTask,
        onCrossFrameInterpolate: crossFrameInterpolate,
        onNavigateSceneFrame: navigateScenePreview,
        scenePlaybackActive,
        onScenePlaybackActiveChange: setScenePlayback,
        onSceneContextChange,
        onSceneTimelineSnapshotChange,
        onImagePlaybackToggleChange,
        onThreeDHistoryBridgeChange,
        onThreeDTrackActionsBridgeChange,
        onThreeDSelectionCardChange,
        onThreeDViewportStatusChange,
        onOpenTrackWorkbench,
        scenePlaybackBlockedReason: scenePropagationPending
          ? "跨帧操作正在保存，请稍候"
          : !scenePlaybackActive && pendingWorkbenchWrites > 0
            ? "工作台正在保存，请稍候"
            : null,
        rightSidebarOpen: workspaceUi.rightOpen,
        rightSidebarWidth: workspaceUi.rightOpen ? workspaceUi.rightPx : 0,
        workbenchLayout: s.workbenchLayout,
        onWorkbenchLayoutChange: s.setWorkbenchLayout,
        workbenchCommon: s.workbenchConfig.common,
        workbenchPointcloud: s.workbenchConfig.pointcloud,
        workbenchConfigLoaded: s.workbenchConfigLoaded,
        onWorkbenchConfigChange: s.setWorkbenchFields,
        onWorkbenchConfigUpdate: s.updateWorkbenchConfig,
        projectRenderingConfig: currentProject?.rendering_config ?? null,
        reviewDiffMode: modeState.diffMode,
        onSetReviewDiffMode: modeState.onSetDiffMode,
        canvasView: s.canvasView,
        onCanvasViewChange: s.setCanvasView,
        camera2DTool: s.tool,
        onSetActiveClass: s.setActiveClass,
        camera2DTemporalScope: lidarScopes?.camera,
        spacePan,
        recentClasses,
        onRecordRecentClass: recordRecentClass,
        onReplaceSelected: s.replaceSelected,
        onMultimodalCameraRolesChange,
        onMultimodalBridgeChange,
        onOpenProjectToolSettings,
        overlays: (
          <WorkbenchStageOverlays
            projectId={projectId}
            taskId={taskId}
            stageKind={stageKind}
            isVideoTask={isVideoTask}
            reviewMode={mode === "review"}
            tool={s.tool}
            videoTool={s.videoTool}
            bboxCreationMode={s.bboxCreationMode}
            onSetBboxCreationMode={s.setBboxCreationMode}
            workbenchConfig={s.workbenchConfig}
            onUpdateWorkbenchConfig={s.updateWorkbenchConfig}
            lockedFields={
              currentProject?.rendering_config?.controlPointsSize != null
                ? new Set(["controlPointsSize"] as const)
                : undefined
            }
            isLocked={isLocked}
            isLockedForActions={isLockedForActions}
            currentProject={currentProject}
            annotationsData={annotationsData}
            videoFrameIndex={s.videoFrameIndex}
            continuousCreation={continuousCreation}
            continuousCreationAllowed={selectionAndContinuous.continuousCreationAllowed}
            setContinuousEnabled={selectionAndContinuous.setContinuousEnabled}
            onPickContinuousClass={selectionAndContinuous.pickContinuousClass}
            maskToolActive={interactiveAi.maskToolActive}
            maskEditor={maskEditor}
            hasPendingMaskDraft={hasPendingMaskDraft}
            maskToolbarBlockReason={maskDomain.maskToolbarBlockReason}
            maskToolbarBaseBlockReason={maskDomain.maskToolbarBaseBlockReason}
            maskCompareInteractionBlocked={maskCompareInteractionBlocked}
            maskPrimary={maskDomain.maskPrimary}
            runMaskInstanceOperation={maskMutations.runMaskInstanceOperation}
            prepareMaskJoin={maskMutations.prepareMaskJoin}
            prepareMaskOverlap={maskMutations.prepareMaskOverlap}
            canPrepareMaskJoin={dialogProps.canPrepareMaskJoin}
            selectedImageRasterMask={maskDomain.selectedImageRasterMask}
            selectedVideoMask={maskDomain.selectedVideoMask}
            maskInstanceCommitting={maskMutations.committing}
            maskInstanceRefreshing={maskMutations.refreshing}
            maskInstanceCommitError={maskMutations.commitError}
            maskInstanceRecovery={maskMutations.recovery}
            maskInstancePreviewDetail={maskMutations.previewDetail}
            maskInstancePreviewRows={maskMutations.previewRows}
            maskInstanceCommitBlocked={maskMutations.commitBlocked}
            openVideoMaskCorrection={maskDomain.videoMaskCorrection.openDialog}
            openAnnotationConversion={maskDomain.openAnnotationConversion}
            videoToolConfirmationOpen={videoToolConfirmationOpen}
            settleVideoToolConfirmation={settleVideoToolConfirmation}
            maskInstanceDeleteConfirmOpen={maskMutations.deleteConfirmOpen}
            setMaskInstanceDeleteConfirmOpen={maskMutations.setDeleteConfirmOpen}
            maskInstanceDeleteCount={maskMutations.deleteCount}
            confirmDestructiveMaskInstanceOperation={
              maskMutations.confirmDestructiveMaskInstanceOperation
            }
            activeAiTool={interactiveAi.activeAiTool}
            activeInteractivePrompt={interactiveAi.activeInteractivePrompt}
            contextToolbar={dialogProps.contextToolbar}
            canRefineSelectedMask={interactiveAi.canRefineSelectedMask}
            selectedMaskPromptSource={interactiveAi.selectedMaskPromptSource}
            mlCapabilities={interactiveAi.mlCapabilities}
            samPolarity={s.samPolarity}
            onSetSamPolarity={s.setSamPolarity}
            routing={aiRouting.routing}
            capabilityError={interactiveAi.capabilityError}
            retryInteractiveCapabilities={interactiveAi.retryInteractiveCapabilities}
            sam={interactiveAi.sam}
            videoSamPendingAccept={maskDomain.videoSamPendingAccept}
            imageActions={imageActions}
            requestVideoSamAccept={maskDomain.requestVideoSamAccept}
            exemplarOutputMode={s.exemplarOutputMode}
            effectiveSingleFrameOutputGeometry={interactiveAi.effectiveSingleFrameOutputGeometry}
            setSingleFrameOutputGeometry={interactiveAi.setSingleFrameOutputGeometry}
            nativeMaskOutputDisabledReason={interactiveAi.nativeMaskOutputDisabledReason}
            handleSetExemplarOutputMode={handleSetExemplarOutputMode}
            modelPref={interactiveAi.modelPref}
            capabilityWarnings={interactiveAi.capabilityWarnings}
            handleFillAttribute={handleFillAttribute}
            backends={aiRouting.backends}
            interactiveBackendId={interactiveAi.interactiveBackendId}
            interactiveVariantGroups={interactiveAi.interactiveVariantGroups}
            interactiveVariantCombos={interactiveAi.interactiveVariantCombos}
            interactiveVariantSlice={interactiveAi.interactiveVariantSlice}
            handleInteractiveVariantChange={interactiveAi.handleInteractiveVariantChange}
            interactiveParamsSchema={interactiveAi.interactiveParamsSchema}
            interactivePrimaryParamsSchema={interactiveAi.interactivePrimaryParamsSchema}
            interactiveAdvancedParamsSchema={interactiveAi.interactiveAdvancedParamsSchema}
            interactiveParamsValue={interactiveAi.interactiveParamsValue}
            handleInteractiveParamsChange={interactiveAi.handleInteractiveParamsChange}
            interactivePresets={interactiveAi.eligiblePresets}
            activeInteractivePreset={interactiveAi.activePreset}
            hasPresetTempEdits={interactiveAi.hasPresetTempEdits}
            presetHotkeys={presetHotkeyLabels}
            onSelectInteractivePreset={requestInteractivePreset}
            onExitInteractivePreset={() => interactiveAi.exitPreset({ silent: true })}
            onResetPresetParams={interactiveAi.resetPresetParams}
            onSelectInteractiveBackend={interactiveAi.selectInteractiveBackend}
            onSelectActiveModelId={interactiveAi.selectActiveModelId}
            selectedAnnotationForPanel={selectedAnnotationForPanel}
            canUseSecondaryInference={canUseSecondaryInference}
            projectAttributeKeys={projectAttributeKeys}
            handleEnsureAttributeFields={handleEnsureAttributeFields}
            pendingDrawing={s.pendingDrawing}
            editingClass={s.editingClass}
            videoSamPendingGeom={maskDomain.videoSamPendingGeom}
            samPendingGeom={imageActions.samPendingGeom}
            videoSamDefaultClass={maskDomain.videoSamDefaultClass}
            samDefaultClass={imageActions.samDefaultClass}
            batchChanging={imageActions.batchChanging}
            batchChangeTarget={imageActions.batchChangeTarget}
            batchChangeToolUnitId={imageActions.batchChangeToolUnitId}
            stageGeom={stageGeom}
            imageViewport={imageViewport}
            classes={classes}
            editingClassClasses={editingClassClasses}
            recentClasses={recentClasses}
            activeClass={s.activeClass}
            handlePickPendingClassAny={maskDomain.handlePickPendingClassAny}
            handlePickPendingClass={imageActions.handlePickPendingClass}
            handleCancelPending={maskDomain.handleCancelPending}
            handleCommitChangeClass={imageActions.handleCommitChangeClass}
            handleChangeClassKeepOpen={imageActions.handleChangeClassKeepOpen}
            changeClassAttrEditing={workspaceUi.changeClassAttrEditing}
            handleCancelChangeClass={imageActions.handleCancelChangeClass}
            handleVideoSamCommitClass={maskDomain.handleVideoSamCommitClass}
            handleSamCommitClass={imageActions.handleSamCommitClass}
            handleVideoSamCancelClass={maskDomain.handleVideoSamCancelClass}
            handleSamCancelClass={imageActions.handleSamCancelClass}
            handleCommitBatchChangeClass={imageActions.handleCommitBatchChangeClass}
            handleCancelBatchChange={imageActions.handleCancelBatchChange}
          />
        ),
      },
      video: {
        originalIdentityPath: task.file_type === "video" ? task.original_identity_path : null,
        videoManifest: videoDomain.videoManifest.data,
        videoManifestLoading: videoDomain.videoManifest.isLoading,
        videoFrameTimetable: videoDomain.videoFrameTimetable.data,
        annotationWritesPending: pendingAnnotationWrites > 0,
        videoChapters: isVideoTask ? videoDomain.videoTimelineChapters : undefined,
        videoTimelineChapterControls,
        videoPropagateRange: videoDomain.propagateHighlight,
        trackerReview: dialogProps.trackerReviewCandidate,
        reviewReference: dialogProps.reviewReference,
        onSeekReviewFrame: dialogProps.seekTrackerReviewFrame,
        videoSegmentRange:
          videoDomain.videoCollaborationEnabled && videoDomain.activeVideoSegment
            ? {
                coreStartFrame: videoDomain.activeVideoSegment.start_frame,
                coreEndFrame: videoDomain.activeVideoSegment.end_frame,
                workStartFrame: videoDomain.activeVideoSegment.work_start_frame,
                workEndFrame: videoDomain.activeVideoSegment.work_end_frame,
              }
            : null,
        videoSampling: videoDomain.videoSampling,
        videoManifestError: videoDomain.videoManifest.error,
        videoTool: s.videoTool,
        keypointSchema: toolView.keypointSchema,
        isVideoToolEnabled,
        onVideoSamPrompt: interactiveAi.onVideoSamPrompt,
        samPolarity: s.samPolarity,
        samCandidates: isVideoTask ? interactiveAi.samDisplayCandidates : undefined,
        samMaskRecords: isVideoTask ? samMaskRecords : undefined,
        onSelectSamMaskCandidate: isVideoTask ? interactiveAi.selectSamMaskCandidate : undefined,
        samActiveIdx: isVideoTask ? interactiveAi.sam.activeIdx : undefined,
        samSessionPoints: isVideoTask
          ? seedCollection.dialog
            ? seedCollection.seeds
                .filter((sd) => sd.frame === s.videoFrameIndex)
                .map(({ pt, polarity, obj }) => ({
                  pt,
                  polarity,
                  obj: dialogProps.seedMultiObj ? obj : undefined,
                }))
            : interactiveAi.sam.sessionPoints
          : undefined,
        samSessionBoxes: !isVideoTask
          ? undefined
          : seedCollection.dialog
            ? seedCollection.boxes
                .filter((sb) => sb.frame === s.videoFrameIndex)
                .map(({ bbox, obj }) => ({
                  bbox,
                  obj: dialogProps.seedMultiObj ? obj : undefined,
                }))
            : dialogProps.candidateBoxesThisFrame.length
              ? dialogProps.candidateBoxesThisFrame
              : undefined,
        videoMaskCandidates: isVideoTask ? dialogProps.candidateMasksThisFrame : undefined,
        videoMaskEditor:
          isVideoTask && !s.videoPlaybackActive ? maskDomain.stageMaskEditor : undefined,
        videoMaskKeyframeActions: isVideoTask ? maskMutations.videoMaskKeyframeActions : undefined,
        onVideoMaskCommit: isVideoTask ? () => void maskDomain.maskPrimary.runPrimary() : undefined,
        onVideoMaskCancel: isVideoTask
          ? () => void maskDomain.maskPrimary.runSecondary()
          : undefined,
        spacePan,
        onSpacePanDragStart: markSpacePanDrag,
        videoFrameIndex: s.videoFrameIndex,
        videoPlaybackActive: s.videoPlaybackActive,
        onVideoPlaybackActiveChange: s.setVideoPlaybackActive,
        videoReviewDisplayMode: mode === "review" ? modeState.diffMode : undefined,
        hiddenVideoTrackIds: s.hiddenVideoTrackIds,
        lockedVideoTrackIds: s.lockedVideoTrackIds,
        trackColorOverrides: s.trackColorOverrides,
        onVideoFrameIndexChange: (frameIndex) => {
          const clampedSegment =
            videoDomain.videoCollaborationEnabled && videoDomain.activeVideoSegment
              ? videoDomain.activeVideoSegment
              : null;
          s.setVideoFrameIndex(
            clampedSegment
              ? Math.max(
                  clampedSegment.work_start_frame,
                  Math.min(clampedSegment.work_end_frame, frameIndex),
                )
              : frameIndex,
          );
        },
        onVideoCreate: videoActions.handleVideoCreate,
        onVideoCreatePointsTrack: videoActions.handleVideoPointsTrackCreate,
        onVideoCreatePoints: videoActions.handleVideoPointsCreate,
        onVideoCreateKeypoints: videoActions.handleVideoKeypointCreate,
        onVideoPendingDraw: videoActions.handleVideoPendingDraw,
        onVideoUpdate: videoActions.handleVideoUpdate,
        onVideoRename: videoActions.handleVideoRename,
        onVideoConvertToBboxes: videoActions.handleVideoConvertToBboxes,
        onVideoComposeTracks: videoActions.handleVideoComposeTracks,
        onToggleHiddenVideoTrack: s.toggleHiddenVideoTrack,
        onToggleLockedVideoTrack: s.toggleLockedVideoTrack,
        onPropagateVideoTrack: seedCollection.openDialog,
        aiBoxes: modeState.diffMode === "final" ? [] : imageActions.aiBoxes,
        onAcceptPrediction: imageActions.handleAcceptPrediction,
        onRejectPrediction: imageActions.handleRejectPrediction,
      },
      image: {
        bboxCreationMode: s.bboxCreationMode,
        continuousCreation: !!continuousCreation,
        resourceCoordinator: rasterResources,
        rasterMaskRecords: imageAnnotationMaskRecords,
        predictionRasterMaskRecords: imagePredictionMaskRecords,
        rasterMaskStatusById: imageRasterMasksStatusById,
        onRetryRasterMask: imageRasterMasksRetry,
        editingRasterMaskId: maskDomain.editingImageRasterMaskId,
        maskReadOnly: maskDomain.imageMaskInteractionBlocked,
        fileUrl,
        imageSource: workbenchImageSource,
        onDisplayedImageChange,
        onRetryImagePyramid: retryWorkbenchImagePyramid,
        mediaKey: imageMediaKey,
        blurhash,
        imageWidth,
        imageHeight,
        thumbnailUrl,
        tool: s.tool,
        fadedAiIds: imageActions.dimmedAiIds,
        nudgeMap,
        pendingGeomMap,
        userBoxes: modeState.diffMode === "raw" ? [] : userBoxes,
        aiBoxes: modeState.diffMode === "final" ? [] : imageActions.aiBoxes,
        spacePan,
        onSpacePanDragStart: markSpacePanDrag,
        imageViewport,
        setFitTick,
        onAcceptPrediction: imageActions.handleAcceptPrediction,
        onRejectPrediction: imageActions.handleRejectPrediction,
        onPatchShapeFlag: imageActions.handlePatchShapeFlag,
        secondaryBarHidden,
        onToggleSecondaryBar: canUseSecondaryInference
          ? () => setSecondaryBarHidden(!secondaryBarHidden)
          : undefined,
        imageClipboardActions: selectionAndContinuous.imageContextMenuClipboard,
        onCommitDrawing: imageActions.handleCommitDrawing,
        onCommitRotatedBbox: imageActions.createRotatedBbox,
        onCommitRotateBbox: imageActions.handleCommitRotateBbox,
        onSamPrompt: (prompt) => {
          if (prompt.kind === "point")
            return interactiveAi.sam.runPoint(prompt.pt, prompt.alt ? 0 : 1);
          if (prompt.kind === "scribble")
            return interactiveAi.sam.runScribble(prompt.points, prompt.alt ? 0 : 1, prompt.width);
          if (prompt.kind === "exemplar")
            return interactiveAi.sam.runExemplar(
              prompt.bbox,
              prompt.alt ? 0 : 1,
              s.exemplarOutputMode,
            );
          return interactiveAi.sam.runBbox(prompt.bbox);
        },
        onCommitMove: imageActions.handleCommitMove,
        onCommitResize: imageActions.handleCommitResize,
        onCommitPolygonGeometry: imageActions.handleCommitPolygonGeometry,
        onCommitKeypointGeometry: imageActions.handleCommitKeypointGeometry,
        onJoinSelected: imageActions.handleJoinSelectedPolygons,
        onCropSelected: imageActions.handleCropSelectedPolygons,
        onCommitPolygonSlice: handleCommitPolygonSlice,
        onStageGeometry: setStageGeom,
      },
      ai: {
        samCandidates: interactiveAi.samDisplayCandidates,
        samMaskRecords,
        onSelectSamMaskCandidate: interactiveAi.selectSamMaskCandidate,
        samActiveIdx: interactiveAi.sam.activeIdx,
        samSessionPoints: interactiveAi.sam.sessionPoints,
        samSessionScribbles: interactiveAi.sam.sessionScribbles,
        samSessionExemplars: interactiveAi.sam.sessionExemplars,
        samSubTool: s.samSubTool,
        samPolarity: s.samPolarity,
        onRefineSamCandidate: imageActions.handleRefineSamCandidate,
      },
      editors: {
        annotationCommentCounts: discussionAndPet.annotationCommentCounts,
        onOpenAnnotationComments:
          stageKind === "image" || stageKind === "video"
            ? (annotationId: string) => void discussionAndPet.openAnnotationComments(annotationId)
            : undefined,
        polygonDraft:
          s.tool === "polygon"
            ? imageActions.polygonHandle
            : s.tool === "polyline"
              ? imageActions.polylineHandle
              : undefined,
        keypointDraft: s.tool === "keypoint" ? imageActions.keypointHandle : undefined,
        keypointSchema: toolView.keypointSchema,
        canvasShapes: discussionAndPet.discussionCanvasEditable ? s.canvasDraft.shapes : [],
        canvasEditable: discussionAndPet.discussionCanvasEditable,
        canvasStroke: s.canvasDraft.stroke,
        onCanvasStrokeCommit: (points, stroke) => {
          if (discussionAndPet.canEditDiscussionCanvas())
            s.appendCanvasShape({ type: "line", points, stroke });
        },
        historicalShapes: hoveredCommentShapes ?? undefined,
        onSetCanvasStroke: (stroke) => {
          if (discussionAndPet.canEditDiscussionCanvas()) s.setCanvasStroke(stroke);
        },
        canvasShapeCount: discussionAndPet.discussionCanvasEditable
          ? s.canvasDraft.shapes.length
          : 0,
        onUndoCanvasShape: () => {
          if (discussionAndPet.canEditDiscussionCanvas()) s.undoCanvasShape();
        },
        onClearCanvasShapes: () => {
          if (discussionAndPet.canEditDiscussionCanvas()) s.clearCanvasShapes();
        },
        onCancelCanvasDraft: () => {
          if (discussionAndPet.canEditDiscussionCanvas()) s.cancelCanvasDraft();
        },
        onDoneCanvasDraft: () => {
          if (discussionAndPet.canEditDiscussionCanvas()) s.endCanvasDraft();
        },
        stageGeom,
        maskEditor: maskDomain.stageMaskEditor,
        projectRenderingConfig: currentProject?.rendering_config ?? null,
        issuePixelFeedbacks: issuePins.issuePixelFeedbacks,
        highlightIssueId: issuePins.activeIssueHighlightId,
        onIssuePinClick: (id) => {
          const issue = issuePins.issuesQuery.data?.items.find((item) => item.id === id);
          if (!issue || issue.project_id !== projectId || issue.task_id !== taskId) return;
          issuePins.highlightIssueFromPin(issue);
          if (isVideoTask && issue) useActiveIssueStore.getState().focusIssue(issue);
        },
        issuePinDropArmed: issuePins.issuePinDropArmed,
        issueNavigationPending: issueNavigation.status === "preparing",
        onIssuePinDrop: issuePins.onIssuePinDrop,
        onSeekIssueFrame,
      },
    },
    videoControlsRef,
    statusBar: {
      userBoxesCount: userBoxes.length,
      aiBoxesCount: imageActions.aiBoxes.length,
      activeClass: continuousCreation ? continuousCreation.className : s.activeClass,
      imageWidth,
      imageHeight,
      cursorStore,
      preannotationProgress,
      preannotationConn,
      preannotationRetries,
      avgLeadMs: avgMs,
      remainingTaskCount,
      offlineQueueCount: offlineQ.queueCount,
      online: offlineQ.online,
      saveState,
      saveError: offlineQ.syncError,
      onShowQueueDrawer: offlineQ.openDrawer,
      lockRemainingMs: remainingMs ?? undefined,
      lockError,
      lockConflict,
      activeVideoSegment: videoDomain.videoCollaborationEnabled
        ? videoDomain.activeVideoSegment
        : null,
      segmentLeaseError: videoDomain.segmentLeaseError,
      threeDStatus: stageKind === "3d" ? threeDViewportStatus : null,
    },
    inspector: {
      open: workspaceUi.rightOpen,
      width: workspaceUi.rightPx,
      onResize: noopResize,
      readOnly: isLocked,
      attrCollapsed: s.attrPanelCollapsed,
      onToggleAttrCollapsed: () => s.setAttrPanelCollapsed(!s.attrPanelCollapsed),
      aiSectionCollapsed: s.aiSectionCollapsed,
      onToggleAiSection: () => s.setAiSectionCollapsed(!s.aiSectionCollapsed),
      manualSectionCollapsed: s.manualSectionCollapsed,
      onToggleManualSection: () => s.setManualSectionCollapsed(!s.manualSectionCollapsed),
      widthMin: SIDEBAR_MIN_PX,
      widthMax: SIDEBAR_MAX_PX,
      widthResetTo: SIDEBAR_RESET_PX,
      taskId: taskId ?? null,
      capabilityWarnings: interactiveAi.capabilityWarnings,
      onFillAttribute: handleFillAttribute,
      aiBoxes: modeState.diffMode !== "final" ? imageActions.aiBoxes : [],
      predictionSourceFilter: imageActions.predictionSourceFilter,
      userBoxes: inspectorUserBoxes ?? userBoxes,
      isSceneTask: !isVideoTask && Boolean(sceneTimelineSnapshot),
      multimodal:
        stageKind === "3d" && multimodalBridge && multimodalBridge.cameras.length > 0
          ? {
              cameras: multimodalBridge.cameras,
              activeCameraRole: getMultimodalCameraRole(s.canvasView),
              allAnnotations: allVisibleTaskAnnotations ?? visibleAnnotationsData,
              primarySceneTrackIds: multimodalBridge.primarySceneTrackIds,
              primaryTrackIds: multimodalBridge.primaryTrackIds,
              ownerSensorRoleByTrackId: multimodalBridge.ownerSensorRoleByTrackId,
              onOpenCamera2D: multimodalBridge.openCamera2D,
              onAdoptProjection: currentProject?.tool_bindings?.bbox?.enabled
                ? multimodalBridge.adoptProjection
                : undefined,
              onConfirmCalibration: multimodalBridge.confirmCalibration,
              onUpdateVisibility: multimodalBridge.updateVisibility,
              liveDraftPsrStore: multimodalBridge.liveDraftPsrStore,
            }
          : null,
      orphanUserBoxIds: orphanAnnotationIds,
      rasterMaskStatusById: imageRasterMasksStatusById,
      onRetryRasterMask: imageRasterMasksRetry,
      selectedId: s.selectedId,
      selectedIds: s.selectedIds,
      dimmedAiIds: imageActions.dimmedAiIds,
      imageWidth,
      imageHeight,
      onSelect: selectionAndContinuous.handleSelectBox,
      onSelectVideoObject: isVideoTask ? requestVideoSelection : undefined,
      onAcceptPrediction: imageActions.handleAcceptPrediction,
      onRejectPrediction: imageActions.handleRejectPrediction,
      onRefinePrediction: imageActions.handleRefinePrediction,
      onRefineUserPolygon: imageActions.handleRefineUserPolygon,
      onEditRasterMask:
        imageMaskPersistenceMode === "native"
          ? selectionAndContinuous.enterImageRasterMaskEdit
          : undefined,
      onClearSelection: () => s.setSelectedId(null),
      onDeleteUserBox: (id: string) => {
        const cameraTarget =
          stageKind === "3d" && multimodalBridge
            ? (allVisibleTaskAnnotations ?? visibleAnnotationsData).find(
                (ann) => ann.id === id && ann.sensor_role != null && ann.sensor_role !== "",
              )
            : undefined;
        if (cameraTarget && multimodalBridge) {
          void multimodalBridge.deleteCameraAnnotation(id);
          return;
        }
        selectionAndContinuous.handleDeleteBox(id);
      },
      onChangeUserBoxClass: (id: string) => {
        const cameraTarget =
          stageKind === "3d" && multimodalBridge
            ? (allVisibleTaskAnnotations ?? visibleAnnotationsData).find(
                (ann) => ann.id === id && ann.sensor_role != null && ann.sensor_role !== "",
              )
            : undefined;
        if (cameraTarget && multimodalBridge) {
          multimodalBridge.startChangeCamera2DClass(id);
          return;
        }
        imageActions.handleStartChangeClass(id);
      },
      onToggleUserBoxFlag: (id: string, flag: "is_locked" | "is_hidden") => {
        const cameraTarget =
          stageKind === "3d" && multimodalBridge
            ? (allVisibleTaskAnnotations ?? visibleAnnotationsData).find(
                (ann) => ann.id === id && ann.sensor_role != null && ann.sensor_role !== "",
              )
            : undefined;
        if (cameraTarget && multimodalBridge) {
          const cur = Boolean(cameraTarget[flag]);
          void multimodalBridge.updateCameraAnnotation(id, { [flag]: cur }, { [flag]: !cur });
          return;
        }
        const ann = (inspectorUserBoxes ?? userBoxes).find((b) => b.id === id);
        if (!ann) return;
        const cur = !!ann[flag];
        imageActions.handlePatchShapeFlag(id, flag, !cur);
      },
      attributeSchema: workspaceUi.selectedAiBox
        ? attributeSchemaForUnit(
            currentProject?.tool_bindings,
            (workspaceUi.selectedAiBox.tool_unit_id as ToolUnitId | null | undefined) ??
              toolUnitForGeometryType(
                workspaceUi.selectedAiBox.geometry?.type ??
                  workspaceUi.selectedAiBox.annotation_type ??
                  "bbox",
              ),
          )
        : selectedAnnotationForPanel?.sensor_role
          ? attributeSchemaForUnit(
              currentProject?.tool_bindings,
              (selectedAnnotationForPanel.tool_unit_id as ToolUnitId | null | undefined) ??
                toolUnitForGeometryType(selectedAnnotationForPanel.geometry.type),
            )
          : toolView.attributeSchema,
      selectedAnnotation: selectedAnnotationForPanel,
      onUpdateAttributes: (annotationId: string, next: Record<string, unknown>) => {
        const cameraTarget =
          stageKind === "3d" && multimodalBridge
            ? (allVisibleTaskAnnotations ?? visibleAnnotationsData).find(
                (ann) =>
                  ann.id === annotationId && ann.sensor_role != null && ann.sensor_role !== "",
              )
            : undefined;
        if (cameraTarget && multimodalBridge) {
          void multimodalBridge.updateCameraAnnotation(
            annotationId,
            { attributes: cameraTarget.attributes ?? {} },
            { attributes: next },
          );
          return;
        }
        handleUpdateAttributes?.(annotationId, next);
      },
      onBulkUpdateAttributes,
      hasMorePredictions,
      isFetchingMorePredictions,
      onFetchMorePredictions,
      currentFrameIndex: isVideoTask
        ? s.videoFrameIndex
        : (sceneTimelineSnapshot?.currentFrame ?? undefined),
      onSeekFrame: isVideoTask
        ? s.setVideoFrameIndex
        : sceneTimelineSnapshot
          ? (frame) => sceneTimelineSnapshot.seekToFrame(frame)
          : undefined,
      trackNumbers: sceneTrackNumbers,
      filterScopeKey: sceneTimelineSnapshot?.sceneId ?? taskId ?? null,
      videoTrackPanel: isVideoTask
        ? (frameFilter) => (
            <div className="contents">
              {renderVideoTrackSidebar(frameFilter)}
              {mode === "review" && videoDomain.videoCollaborationEnabled && taskId && (
                <VideoTrackQualitySidebar
                  taskId={taskId}
                  onSeekFrame={s.setVideoFrameIndex}
                  onPreviewIssue={videoDomain.handlePreviewVideoQualityIssue}
                />
              )}
            </div>
          )
        : sceneTimelineSnapshot
          ? (frameFilter) => (
              <SceneTracksSection
                snapshot={sceneTimelineSnapshot}
                trackNumbers={sceneTrackNumbers}
                selectedTrackId={selectedAnnotationForPanel?.track_id ?? null}
                selectedId={s.selectedId}
                selectedIds={s.selectedIds}
                currentFrameAnnotations={
                  stageKind === "3d"
                    ? (allVisibleTaskAnnotations ?? visibleAnnotationsData)
                    : visibleAnnotationsData
                }
                modality={stageKind === "3d" ? "3d" : "2d"}
                cameras={stageKind === "3d" ? multimodalBridge?.cameras : undefined}
                onOpenCamera2D={stageKind === "3d" ? multimodalBridge?.openCamera2D : undefined}
                frameFilter={frameFilter}
                collapsed={s.trackSectionCollapsed}
                onToggleCollapsed={() => s.setTrackSectionCollapsed(!s.trackSectionCollapsed)}
                readOnly={isLockedForActions}
                attributeSchema={toolView.attributeSchema}
                onSelectAnnotation={selectionAndContinuous.handleSelectBox}
                onToggleFlag={(id, flag) => {
                  const cameraTarget =
                    stageKind === "3d" && multimodalBridge
                      ? (allVisibleTaskAnnotations ?? visibleAnnotationsData).find(
                          (ann) =>
                            ann.id === id && ann.sensor_role != null && ann.sensor_role !== "",
                        )
                      : undefined;
                  if (cameraTarget && multimodalBridge) {
                    const cur = Boolean(cameraTarget[flag]);
                    void multimodalBridge.updateCameraAnnotation(
                      id,
                      { [flag]: cur },
                      { [flag]: !cur },
                    );
                    return;
                  }
                  const ann = (inspectorUserBoxes ?? userBoxes).find((b) => b.id === id);
                  if (!ann) return;
                  imageActions.handlePatchShapeFlag(id, flag, !ann[flag]);
                }}
                onChangeClass={(id) => {
                  const cameraTarget =
                    stageKind === "3d" && multimodalBridge
                      ? (allVisibleTaskAnnotations ?? visibleAnnotationsData).find(
                          (ann) =>
                            ann.id === id && ann.sensor_role != null && ann.sensor_role !== "",
                        )
                      : undefined;
                  if (cameraTarget && multimodalBridge) {
                    multimodalBridge.startChangeCamera2DClass(id);
                    return;
                  }
                  imageActions.handleStartChangeClass(id);
                }}
                onDeleteAnnotation={(id) => {
                  const cameraTarget =
                    stageKind === "3d" && multimodalBridge
                      ? (allVisibleTaskAnnotations ?? visibleAnnotationsData).find(
                          (ann) =>
                            ann.id === id && ann.sensor_role != null && ann.sensor_role !== "",
                        )
                      : undefined;
                  if (cameraTarget && multimodalBridge) {
                    void multimodalBridge.deleteCameraAnnotation(id);
                    return;
                  }
                  selectionAndContinuous.handleDeleteBox(id);
                }}
                onUpdateAttributes={(annotationId, next) => {
                  const cameraTarget =
                    stageKind === "3d" && multimodalBridge
                      ? (allVisibleTaskAnnotations ?? visibleAnnotationsData).find(
                          (ann) =>
                            ann.id === annotationId &&
                            ann.sensor_role != null &&
                            ann.sensor_role !== "",
                        )
                      : undefined;
                  if (cameraTarget && multimodalBridge) {
                    void multimodalBridge.updateCameraAnnotation(
                      annotationId,
                      { attributes: cameraTarget.attributes ?? {} },
                      { attributes: next },
                    );
                    return;
                  }
                  handleUpdateAttributes?.(annotationId, next);
                }}
                onOpenTrackOps={threeDTrackActionsBridge?.openTrackOps}
                onPlayObjectLoop={threeDTrackActionsBridge?.togglePlayObjectLoop}
                activeLoopTrackId={threeDTrackActionsBridge?.activeLoopTrackId ?? null}
              />
            )
          : undefined,
    },
    videoChapters: isVideoTask
      ? {
          datasetItemId: videoDomain.videoDatasetItemId,
          frameIndex: s.videoFrameIndex,
          maxFrame: Math.max(0, videoDomain.videoFrameCount - 1),
          timebase: videoDomain.videoChapterTimebase,
          canEdit: !isLocked && isOwner,
          onSeekFrame: s.setVideoFrameIndex,
          timelineDraftArmed: videoDomain.chapterDraftArmed,
          onToggleTimelineDraft: () => videoDomain.setChapterDraftArmed((v) => !v),
          draftRange: videoDomain.chapterDraft,
          onConsumeDraftRange: () => videoDomain.setChapterDraft(null),
          hoveredChapterId: videoDomain.hoveredChapterId,
          onHoverChapter: videoDomain.setHoveredChapterId,
        }
      : null,
    trackWorkbench: (() => {
      const eligible2D = new Set(["bbox", "rotated_bbox", "polygon", "multi_polygon", "keypoint"]);
      const partitioned3D =
        stageKind === "3d"
          ? partitionMultimodalAnnotations(allVisibleTaskAnnotations ?? visibleAnnotationsData)
          : null;
      const eligibleAnns =
        stageKind === "3d"
          ? (partitioned3D?.primaryAnnotations ?? []).filter(
              (ann) => ann.geometry?.type === "box_3d",
            )
          : stageKind === "image"
            ? visibleAnnotationsData.filter((ann) => eligible2D.has(ann.geometry?.type ?? ""))
            : [];
      const eligibleIdSet = new Set(eligibleAnns.map((ann) => ann.id));
      const excludedCount =
        stageKind === "image"
          ? visibleAnnotationsData.filter((ann) => !eligible2D.has(ann.geometry?.type ?? "")).length
          : 0;
      const selectedEligibleIds = s.selectedIds.filter((id) => eligibleIdSet.has(id));
      return {
        stageKind,
        taskId: sidePanelTaskId ?? taskId ?? null,
        readOnly: isLockedForActions || scenePlaybackActive,
        sceneTimeline: sceneTimelineSnapshot,
        sceneTrackNumbers,
        selectedAnnotationIds: selectedEligibleIds,
        selectedTrackId: selectedAnnotationForPanel?.track_id ?? null,
        selectedGeometryType: selectedAnnotationForPanel?.geometry?.type ?? null,
        eligibleAnnotationCount: eligibleAnns.length,
        excludedAnnotationCount: excludedCount,
        cameras: stageKind === "3d" ? multimodalBridge?.cameras : undefined,
        activeCameraRole: stageKind === "3d" ? getMultimodalCameraRole(s.canvasView) : null,
        activeSurface: stageKind === "3d" ? (multimodalSurface ?? "3d") : undefined,
        cameraAnnotationsByRole:
          stageKind === "3d" ? partitioned3D?.cameraAnnotationsByRole : undefined,
        selectedAnnotation: selectedAnnotationForPanel,
        allSelectedIds: s.selectedIds,
        request: trackWorkbenchRequest,
        renderVideoTrackWorkbench: isVideoTask
          ? () => renderVideoTrackSidebar("current", "panel")
          : undefined,
      };
    })(),
    floatingSelection: selectionCard,
    pet: {
      enabled: s.workbenchConfig.common.petEnabled && !imageAnalysisOpen,
      context: discussionAndPet.petContext,
      onExpand: workspaceUi.expandSelectionCard,
    },
    aiPopover: {
      aiModel: aiRouting.aiModel,
      aiRunning,
      aiBoxCount: dialogProps.aiPopoverBoxCount,
      runUnavailableReason: aiExecution.aiRunUnavailableReason,
      request: aiRequest.presentation,
      onRetryRequest: aiRequest.retry,
      onCancelRequest: aiRequest.cancel,
      onReviewCandidates: () => workspaceCommands.current?.show("inspector"),
      isVideoTask,
      isSceneTask: Boolean(sceneHeaderContext),
      confThreshold: s.confThreshold,
      aiTakeoverRate: imageActions.aiTakeoverRate,
      onClose: () => {
        workspaceCommands.current?.hide("ai-task");
      },
      onRunAi: isVideoTask ? aiExecution.handleRunVideoFrameAi : aiExecution.handleRunAi,
      hasProjectPipeline: aiRouting.hasProjectPipeline,
      projectPipelineStageCount: aiRouting.projectPipelineStageCount,
      projectPipelineRunnable: aiRouting.projectPipelineRunnable,
      pipelineMissingBackendCount: aiRouting.pipelineMissingBackends.length,
      onRunPipeline: aiExecution.handleRunAiPipeline,
      onAcceptAll: imageActions.handleAcceptAll,
      batchEligibleCount: dialogProps.aiPopoverBatchEligibleCount,
      onSetConfThreshold: s.setConfThreshold,
      taskAiCost: taskAiMeta.totalCost,
      taskAiAvgMs: taskAiMeta.avgMs,
      taskAiPredictionCount: taskAiMeta.count,
      cfg: aiExecution.preCfg,
      backends: aiRouting.backends,
      selectedBackendId: aiRouting.batchBackendId,
      onSelectBackend: aiRouting.selectBatchBackend,
      projectMlBackendId: currentProject?.ml_backend_id ?? null,
      projectId: currentProject?.id ?? null,
    },
    hotkeys: {
      open: showHotkeys,
      onClose: () => setShowHotkeys(false),
      attributeSchema: toolView.attributeSchema,
      stageKind,
      shortcuts: workspaceUi.shortcutPrefs,
      isPersonal,
    },
    pluginPanel: {
      bridge: pluginBridge,
      onVisibilityChange: onPluginPanelVisibilityChange,
      detachedPanelKeys: detachedPluginPanelKeys,
      onDetachPanel:
        workspaceUi.workspaceState.pluginLayout?.compact || workspaceUi.workspaceState.disabled
          ? undefined
          : (key: string, detachMode: "split" | "float") => {
              workspaceCommands.current?.detachPluginPanel?.(key, detachMode);
            },
      onFocusDetachedPanel: (key: string) => {
        workspaceCommands.current?.focusPluginPanel?.(key);
      },
      onRedockDetachedPanel: (key: string) => {
        workspaceCommands.current?.redockPluginPanel?.(key);
      },
    },
    offlineQueue: {
      open: offlineQ.drawerOpen,
      onClose: offlineQ.closeDrawer,
      currentTaskId: taskId,
      queueScope: offlineQ.queueScope,
      syncError: offlineQ.syncError,
      onRetrySyncError: offlineQ.retrySyncError,
      onClearSyncError: offlineQ.clearSyncError,
      onFlushOne: offlineQ.flushOne,
      onFlushAll: offlineQ.flushAll,
      classifyError: offlineQ.classifyError,
    },
    workbenchSettings: {
      open: workbenchSettingsOpen,
      onClose: () => setWorkbenchSettingsOpen(false),
      projectRenderingConfig: currentProject?.rendering_config ?? null,
      hideOrphanAnnotations,
      onToggleHideOrphans: () => setHideOrphanAnnotations((value) => !value),
      secondaryBarHidden,
      onToggleSecondaryBar: canConfigureSecondaryInference
        ? () => setSecondaryBarHidden(!secondaryBarHidden)
        : undefined,
    },
    conflict: {
      open: conflictOpen,
      onReload: handleConflictReload,
      onOverwrite: handleConflictOverwrite,
      onClose: () => setConflictOpen(false),
    },
    deleteConfirm: selectionAndContinuous.deleteConfirm
      ? {
          open: true,
          count: selectionAndContinuous.deleteConfirm.count,
          onCancel: selectionAndContinuous.closeDeleteConfirm,
          onConfirm: selectionAndContinuous.confirmDelete,
        }
      : undefined,
    guidePanel:
      ANNOTATION_GUIDE_UI_ENABLED && projectId
        ? {
            projectId,
            userId: meUserId ?? null,
            guideVersion: annotationGuideVersion(
              (currentProject as unknown as { annotation_guide?: string | null } | undefined)
                ?.annotation_guide,
            ),
            content:
              (currentProject as unknown as { annotation_guide?: string | null } | undefined)
                ?.annotation_guide ?? null,
          }
        : undefined,
    discussionPanel: {
      navigation: discussionAndPet.discussionNavigation,
      onCreateTaskIssue: issuePins.openTaskIssue,
      onCreatePixelIssue:
        stageKind === "image" || stageKind === "video"
          ? () => {
              if (!issuePins.issuePinDropArmed) issuePins.onToggleIssuePinDrop();
            }
          : undefined,
      openIssueCount: issuePins.openIssueCount,
      openIssueCountLoading: issuePins.openIssueCountLoading,
      openIssueCountError: issuePins.openIssueCountError,
      allowProjectIssueScope: isVideoTask,
      maskQc:
        mode === "review" && projectId && taskId
          ? {
              projectId,
              taskId,
              activeIssue: maskQcReview.issue,
              phase: maskQcReview.phase,
              error: maskQcReview.error,
              compare: maskQcReview.compare,
              baseline: maskQcReview.baseline,
              aiCandidateAvailable: maskQcAiCandidateRef.current !== null,
              trackerCandidates: maskQcReview.issue
                ? getMaskQcTrackerCandidates(
                    maskQcReview.issue,
                    maskQcReview.issue.frame_start ?? 0,
                  )
                : [],
              trackerCandidateKey: maskQcReview.trackerCandidate?.key ?? null,
              mode: maskQcReview.mode,
              onNavigateIssue: (issue) => {
                void maskQcReview.navigate(issue);
              },
              onReplayFeedback: maskQcReview.replayFeedback,
              onRetryNavigation: maskQcReview.retry,
              onClearIssue: maskQcReview.clear,
              onSetMode: maskQcReview.setMode,
              onSetBaseline: maskQcReview.setBaseline,
              onSetTrackerCandidate: maskQcReview.setTrackerCandidate,
              onDecideTrackerRegion: async (issue, candidate, decision) => {
                const outcome = await videoDomain.trackerJobs.decide(candidate.jobId, {
                  qc_issue_id: issue.id,
                  candidate_digest: candidate.digest,
                  decision,
                });
                if (outcome.ok) maskQcReview.clear();
                return outcome;
              },
              onUpdateIssue: maskQcReview.updateIssue,
            }
          : undefined,
      annotationId: selectedAnnotationForPanel?.id ?? null,
      taskId: sidePanelTaskId ?? taskId ?? null,
      projectId: projectId ?? null,
      currentUserId: meUserId ?? null,
      annotationDiscussionRequest:
        discussionAndPet.annotationDiscussionRequestOwnerRef.current === (meUserId ?? null)
          ? discussionAndPet.annotationDiscussionRequest
          : null,
      onAnnotationDiscussionRequestConsumed: (requestId) => {
        discussionAndPet.setAnnotationDiscussionRequest((current) =>
          current?.requestId === requestId ? null : current,
        );
      },
      annotationClassById: discussionAndPet.discussionAnnotationClassById,
      onSelectAnnotation: (annotationId) => {
        if (annotationsRef.current.some((ann) => ann.id === annotationId))
          selectionAndContinuous.handleSelectBox(annotationId);
      },
      backgroundUrl: workbenchImagePreview,
      imageWidth,
      imageHeight,
      enableCanvasDrawing: stageKind !== "3d",
      enableTaskCanvasDrawing: stageKind === "image",
      liveCanvas:
        stageKind === "image"
          ? {
              active: discussionAndPet.discussionCanvasEditable,
              result: s.canvasDraft.pendingResult,
              resultId: s.canvasDraft.resultId,
              origin: s.canvasDraft.origin,
              onStart: (initial, origin) => {
                const current = discussionAndPet.discussionCanvasContextRef.current;
                const target = origin?.target;
                if (
                  !origin ||
                  !target ||
                  !discussionDraftStore?.isOwned(origin) ||
                  target.projectId !== current.projectId ||
                  target.taskId !== current.taskId ||
                  (target.kind === "annotation" &&
                    !annotationsRef.current.some((ann) => ann.id === target.annotationId)) ||
                  target.kind === "issue"
                )
                  return;
                s.beginCanvasDraft(
                  target.kind === "annotation" ? target.annotationId : null,
                  initial,
                  origin,
                );
              },
              onConsume: (resultId) => s.consumeCanvasResult(resultId ?? undefined),
            }
          : undefined,
      commentAnchor: videoCommentAnchor,
      onSeekFrame: isVideoTask ? s.setVideoFrameIndex : undefined,
      collapsed: s.discussionCollapsed,
      onToggleCollapsed: () => s.setDiscussionCollapsed(!s.discussionCollapsed),
    },
    historyPanel: {
      annotationId: selectedAnnotationForPanel?.id ?? null,
      taskId: sidePanelTaskId ?? taskId ?? null,
      projectId: projectId ?? null,
      annotationClassById: discussionAndPet.discussionAnnotationClassById,
    },
    classCreateModal: classCreation?.modalProps,
  };
}
