import {
  useCallback,
  useContext,
  useLayoutEffect,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
} from "react";
import { useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useIsMutating, useQueryClient } from "@tanstack/react-query";
import { useToastStore } from "@/components/ui/Toast";
import { registerDesktopUnsavedGuard } from "@/api/desktopBridge";
import { annotationSlicesApi, type PolygonSliceCommitRequest } from "@/api/annotationSlices";
import { pluginPanelKey } from "@/api/pluginUi";
import type { AnnotationCommentAnchor } from "@/api/comments";
import type { MaskQcIssue } from "@/api/maskQc";
import { useProject } from "@/hooks/useProjects";
import { WorkbenchImageReadContext } from "@/hooks/workbenchImageRead";
import { workbenchQueueParams } from "@/hooks/workbenchOpeningQueries";
import { useProjectAccess } from "@/hooks/useProjectAccess";
import { isQueryPaused } from "@/pages/shared/QueryState";
import {
  annotationQueryKey as buildAnnotationQueryKey,
  useTaskList,
  useTask,
  useAnnotations,
  useCreateAnnotation,
  useDeleteAnnotation,
  useUpdateAnnotation,
  useSubmitTask,
  useMaskCapabilities,
} from "@/hooks/useTasks";
import { usePredictions } from "@/hooks/usePredictions";
import { useAnnotationBulkUpdate } from "@/hooks/useAnnotationGroup";
import { usePreannotationProgress } from "@/hooks/usePreannotation";
import { useTaskLock } from "@/hooks/useTaskLock";
import { createWorkbenchCursorStore } from "./workbenchCursorStore";
import { useAcceptNativeMaskCandidate } from "@/hooks/useAcceptNativeMaskCandidate";
import { useBatches } from "@/hooks/useBatches";
import { useBatchEventsSocket } from "@/hooks/useBatchEventsSocket";
import { useIsProjectOwner } from "@/hooks/useIsProjectOwner";
import { usePermissions } from "@/hooks/usePermissions";
import type { TaskResponse, AnnotationResponse } from "@/types";
import {
  CAMERA_2D_VECTOR_TOOL_UNIT_IDS,
  THREE_D_TOOL_UNIT_IDS,
  type ToolUnitId,
} from "@/constants/toolUnits";
import { isCurrentAuthOwner, useAuthStore } from "@/stores/authStore";
import {
  resolveWorkbenchReturnTo,
  updateWorkbenchUrlSearch,
  parseWorkbenchDiscussionRequest,
} from "@/utils/workbenchNavigation";
import {
  ensurePointCloudNavigationGeneration,
  pointCloudNavigationGenerationForTask,
  publishPointCloudNavigationTrace,
} from "@/utils/pointCloudNavigationDiagnostics";
import { useAnnotateMode } from "../modes/useAnnotateMode";
import { useReviewMode } from "../modes/useReviewMode";
import type { WorkbenchWorkspaceCommands } from "../layout/workbenchPanelRegistry";
import type { WorkspacePluginHostState } from "../layout/workbenchLayoutSnapshot";
import { WorkbenchLayout } from "../shell/WorkbenchLayout";
import type {
  TrackWorkbenchOpenRequest,
  TrackWorkbenchRequest,
} from "../shell/TrackWorkbenchPanel";
import type { ThreeDSelectionCardModel } from "../shell/selectionCard/ThreeDSelectionCardContent";
import type { SceneHeaderContext } from "../playback/playbackDockModel";
import type { SceneTimelineSnapshot } from "../playback/sceneTrackContext";
import { syncStableSceneTrackNumbers } from "../stages/three-d/geometry/sceneTrackNumbers";
import type {
  MultimodalWorkbenchBridge,
  ThreeDHistoryBridge,
  ThreeDTrackActionsBridge,
} from "../stages/three-d/ThreeDWorkbench";
import type { ThreeDViewportStatusProps } from "../stages/three-d/ThreeDViewportStatus";
import { setActiveClassesConfig, UNKNOWN_CLASS } from "../stage/colors";
import type { VideoStageControls } from "../stage/videoStageControls";
import type { VideoTimelineChapterControls } from "../stage/videoTimelineTypes";
import type { VideoTrackerPropagateDialog } from "../stage/VideoTrackerPropagateDialog";
import type { VideoMaskCorrectionDialog } from "../stage/VideoMaskCorrectionDialog";
import type { VideoTrackerReviewBar } from "../stage/VideoTrackerReviewBar";
import type { MaskConversionDialog } from "../stage/MaskConversionDialog";
import {
  isVideoBbox,
  isVideoMaskTrack,
  isVideoTrack,
  resolveTrackAtFrame,
} from "../stage/videoStageGeometry";
import { workbenchImagePreviewUrl } from "../stage/useWorkbenchImageSource";
import { isAIToolId, type ToolId } from "../stage/tools";
import { lidarToolScopes } from "../stage/lidarToolUnits";
import { toolUnitForTool } from "../stage/tools/toolUnits";
import {
  hasEnabledCamera2DToolUnits,
  resolveCamera2DOwnershipKind,
} from "../stages/three-d/multimodalAnnotations";
import { videoToolUnit, videoToolEnabled } from "../stage/videoToolUnits";
import { useRasterMaskRecords } from "../stage/shared/useRasterMaskRecords";
import { useRasterMaskWorkerPool } from "../stage/shared/useRasterMaskWorkerPool";
import { useRasterResourceCoordinator } from "../stage/shared/useRasterResourceCoordinator";
import { useImageAnnotationActions } from "../stages/image/useImageAnnotationActions";
import { useVideoAnnotationActions } from "../stages/video/useVideoAnnotationActions";
import { resolveCrossFrameNavigation } from "./crossFrameTarget";
import { useDiscussionDraftStore } from "./DiscussionDraftProvider";
import {
  buildImageRasterMaskDescriptors,
  buildImagePredictionMaskDescriptors,
} from "./imageRasterMaskDescriptors";
import { useContinuousCreationGuard } from "./manualImageCreation";
import { resolveInitialOutputMode, writeStoredOutputMode } from "./samTextOutput";
import {
  LatestTaskNavigationScheduler,
  runWorkbenchLeaveGuards,
  TASK_NAVIGATION_SETTLE_MS,
} from "./taskNavigation";
import { annotationToBox, collectOccludedKeys } from "./transforms";
import { useActiveIssueStore } from "./useActiveIssueStore";
import { useConflictResolution } from "./useConflictResolution";
import { useHoveredCommentStore, selectEffectiveShapes } from "./useHoveredCommentStore";
import type { TextOutputMode } from "./useInteractiveAI";
import { useIssuePins } from "./useIssuePins";
import {
  promptMaskLeaveChoice,
  useMaskEditorSession,
  type MaskSessionKey,
} from "./useMaskEditorSession";
import { useMaskMutationWorkflows } from "./useMaskMutationWorkflows";
import {
  useMaskQcReview,
  collectMaskQcTrackerCandidates,
  type MaskQcLocalAiCandidate,
  type MaskQcTrackerCandidate,
} from "./useMaskQcReview";
import { usePendingGeom } from "./usePendingGeom";
import { usePredictionPropagation } from "./usePredictionPropagation";
import { useRecentClasses } from "./useRecentClasses";
import { useSecondaryBarHiddenPref } from "./useSecondaryBarHiddenPref";
import { useSecondaryCapabilities } from "./useSecondaryInference";
import { useSessionStats } from "./useSessionStats";
import { useToolBindings, classesForUnit } from "./useToolBindings";
import { useVideoIssueNavigation } from "./useVideoIssueNavigation";
import { useVideoToolCommands } from "./useVideoToolCommands";
import { createImageViewportStore } from "./useViewportTransform";
import { useWorkbenchAiRequest } from "./useWorkbenchAiRequest";
import { useWorkbenchHotkeys } from "./useWorkbenchHotkeys";
import {
  annotationsForTask,
  canAcquireWorkbenchTaskLock,
  promptOfTool,
  resolveMaskEditorSize,
  resolveVideoTimelineRangePurpose,
  shouldShowInManualAnnotationSection,
  videoAnnotationQueriesEnabled,
} from "./useWorkbenchShellModel.helpers";
import {
  CAMERA_2D_VECTOR_TOOLS,
  canEnableSplitView,
  getMultimodalActiveSurface,
  getMultimodalCameraRole,
  selectCameraTabInView,
  switchSplitActiveSurface,
  toggleSplitView,
  useWorkbenchState,
  type VideoTool,
} from "./useWorkbenchState";
import { markWorkbenchPrimaryAssetReady, useWorkbenchSecondaryReady } from "./workbenchReadySignal";
import { isWorkbenchInteractionBlocked } from "./workbenchInteractionGuards";
import { resolveSubmitBlockedReason, useWorkbenchTaskFlow } from "./useWorkbenchTaskFlow";
import { useWorkbenchTaskImage } from "./useWorkbenchTaskImage";
import { useWorkbenchTaskSample } from "./useWorkbenchTaskSample";
import { useWorkbenchSelectionCard } from "./shell/buildSelectionCard";
import {
  buildWorkbenchDialogProps,
  type WorkbenchShellIssueSection,
} from "./shell/buildWorkbenchDialogProps";
import { useWorkbenchPluginBridge } from "./useWorkbenchPluginBridge";
import { buildWorkbenchLayoutProps } from "./shell/buildWorkbenchLayoutProps";
import { useWorkbenchAiExecution, useWorkbenchAiRouting } from "./shell/useWorkbenchAiRouting";
import { useWorkbenchClassCreation } from "./shell/useWorkbenchClassCreation";
import { useWorkbenchDiscussionAndPet } from "./shell/useWorkbenchDiscussionAndPet";
import {
  useWorkbenchAnnotationAttributes,
  useWorkbenchAnnotationHistory,
  useWorkbenchProjectAttributes,
} from "./shell/useWorkbenchHistoryAndAttributes";
import { useWorkbenchInteractiveAi } from "./shell/useWorkbenchInteractiveAi";
import { resolveInteractivePresetHotkeys } from "./interactivePresets";
import { useWorkbenchMaskAndVideoSam } from "./shell/useWorkbenchMaskAndVideoSam";
import { useWorkbenchPrefetchAndOffline } from "./shell/useWorkbenchPrefetchAndOffline";
import { useWorkbenchSelectionAndContinuous } from "./shell/useWorkbenchSelectionAndContinuous";
import { useBboxNudges } from "./useBboxNudges";
import { useWorkbenchTaskNavigation } from "./shell/useWorkbenchTaskNavigation";
import { useWorkbenchVideoDomain } from "./shell/useWorkbenchVideoDomain";
import { useWorkbenchWorkspaceUi } from "./shell/useWorkbenchWorkspaceUi";

type WorkbenchShellMode = "annotate" | "review";

export interface UseWorkbenchShellModelParams {
  mode?: WorkbenchShellMode;
}

interface WorkbenchShellReadyModel {
  kind: "ready";
  layout: Omit<ComponentProps<typeof WorkbenchLayout>, "videoTracker">;
  propagateDialog: ComponentProps<typeof VideoTrackerPropagateDialog>;
  maskCorrectionDialog: ComponentProps<typeof VideoMaskCorrectionDialog>;
  conversionDialog: ComponentProps<typeof MaskConversionDialog>;
  trackerReview: ComponentProps<typeof VideoTrackerReviewBar>;
  issueSection?: WorkbenchShellIssueSection;
}

export type UseWorkbenchShellModelResult =
  | { kind: "loading" }
  | { kind: "empty"; icon: "warning" | "inbox"; message: string; onBack: () => void }
  | { kind: "paused"; resource: string; onBack: () => void }
  | { kind: "task-list-error"; error: Error; onRetry: () => void; onBack: () => void }
  | WorkbenchShellReadyModel;

export function useWorkbenchShellModel({
  mode = "annotate",
}: UseWorkbenchShellModelParams): UseWorkbenchShellModelResult {
  const { id: routeId } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const currentPath = `${location.pathname}${location.search}${location.hash}`;
  const returnTo = searchParams.get("returnTo");
  const requestedBatchId = searchParams.get("batch");
  const requestedTaskId = searchParams.get("task");
  const discussionRequest = useMemo(
    () => parseWorkbenchDiscussionRequest(location.search),
    [location.search],
  );
  const requestedFocusId = discussionRequest.status === "none" ? searchParams.get("focus") : null;
  const requestedTrackId = searchParams.get("track");
  const requestedFrameIndex = (() => {
    if (discussionRequest.status !== "none") return null;
    const raw = searchParams.get("frame");
    if (raw === null) return null;
    const value = Number(raw);
    return Number.isInteger(value) && value >= 0 ? value : null;
  })();
  const backTarget = useMemo(
    () => resolveWorkbenchReturnTo(returnTo, currentPath),
    [returnTo, currentPath],
  );
  const maskNavigationGuardRef = useRef<() => Promise<boolean>>(async () => true);
  const taskNavigationSchedulerRef = useRef<LatestTaskNavigationScheduler | null>(null);
  if (taskNavigationSchedulerRef.current === null) {
    taskNavigationSchedulerRef.current = new LatestTaskNavigationScheduler(
      TASK_NAVIGATION_SETTLE_MS,
    );
  }
  const taskNavigationScheduler = taskNavigationSchedulerRef.current;
  const maskInstanceTransitionInFlightRef = useRef(false);
  useEffect(() => {
    taskNavigationScheduler.activate();
    return () => taskNavigationScheduler.dispose();
  }, [taskNavigationScheduler]);
  const cancelVideoIssueNavigationRef = useRef<() => void>(() => {});
  const videoLeaveGuardRef = useRef<(isRelevant: () => boolean) => Promise<boolean>>(
    async () => true,
  );
  const onBack = useCallback(() => {
    cancelVideoIssueNavigationRef.current();
    const owner = useAuthStore.getState().user?.id;
    void taskNavigationScheduler.schedule(backTarget, async (signal) => {
      const allowed = await runWorkbenchLeaveGuards(
        videoLeaveGuardRef.current,
        () => maskNavigationGuardRef.current(),
        () => !signal.aborted && !!owner && isCurrentAuthOwner(owner),
      );
      if (!allowed) return false;
      navigate(backTarget);
      return true;
    });
  }, [navigate, backTarget, taskNavigationScheduler]);
  const updateUrl = useCallback(
    (opts: {
      batchId?: string | null;
      taskId?: string | null;
      replace?: boolean;
      maskGuardApproved?: boolean;
    }) => {
      const nextUrl = updateWorkbenchUrlSearch(location, opts);
      if (opts.maskGuardApproved) {
        if (nextUrl !== currentPath) navigate(nextUrl, { replace: opts.replace ?? false });
        return;
      }
      void maskNavigationGuardRef.current().then((allowed) => {
        if (allowed && nextUrl !== currentPath) {
          navigate(nextUrl, { replace: opts.replace ?? false });
        }
      });
    },
    [currentPath, location, navigate],
  );
  const pushToast = useToastStore((s) => s.push);
  const queryClient = useQueryClient();

  const projectQuery = useProject(routeId ?? "");
  const { data: currentProject, isLoading: isProjectLoading } = projectQuery;
  const projectId = currentProject?.id;
  const projectAccess = useProjectAccess(projectId);
  const requiredWriteCapability = mode === "review" ? "review.write" : "annotation.write";
  const projectWriteBlocked =
    !projectId ||
    projectAccess.isLoading ||
    projectAccess.isError ||
    !projectAccess.hasCapability(requiredWriteCapability);
  const projectName = currentProject?.name ?? "标注工作台";
  const projectDisplayId = currentProject?.display_id ?? "—";

  const s = useWorkbenchState();
  const meUserId = useAuthStore((state) => state.user?.id);
  const isPersonal = useAuthStore((state) => state.user?.edition === "personal");
  const secondaryReady = useWorkbenchSecondaryReady(s.currentTaskId ?? requestedTaskId);
  const projectPaintedRef = useRef<{ owner: string | null; projectId: string | undefined }>({
    owner: null,
    projectId: undefined,
  });
  const currentOwnerKey = meUserId ?? null;
  if (
    projectPaintedRef.current.owner !== currentOwnerKey ||
    projectPaintedRef.current.projectId !== projectId
  ) {
    projectPaintedRef.current = { owner: currentOwnerKey, projectId: undefined };
  }
  if (secondaryReady && projectId) {
    projectPaintedRef.current = { owner: currentOwnerKey, projectId };
  }
  const projectSecondaryReady =
    secondaryReady ||
    (Boolean(projectId) &&
      projectPaintedRef.current.owner === currentOwnerKey &&
      projectPaintedRef.current.projectId === projectId);
  const secondaryProjectId = projectSecondaryReady ? projectId : undefined;

  const aiRouting = useWorkbenchAiRouting({
    projectId: secondaryProjectId,
    currentProject,
  });
  const {
    backends,
    batchBackendId,
    aiModel,
    routing,
    aiUnavailableReason,
    trackerUnavailableReason,
    notifyAiUnavailable,
    projectPipeline,
    availableBackendIds,
    pipelineMissingBackends,
  } = aiRouting;

  const continuousOwnerKey = useAuthStore((state) =>
    state.user?.id && state.sessionId ? JSON.stringify([state.user.id, state.sessionId]) : null,
  );
  const { hasPermission } = usePermissions();
  const pendingDiscussionTaskSwitch = Boolean(
    s.currentTaskId &&
    (discussionRequest.status === "invalid" ||
      (discussionRequest.status === "valid" && s.currentTaskId !== discussionRequest.taskId)),
  );
  const [selectedBatchId, setSelectedBatchId] = useState<string | null>(requestedBatchId);
  useEffect(() => {
    if (pendingDiscussionTaskSwitch) return;
    setSelectedBatchId((prev) => (prev === requestedBatchId ? prev : requestedBatchId));
  }, [requestedBatchId, pendingDiscussionTaskSwitch]);
  const { data: batchList } = useBatches(secondaryProjectId ?? "", undefined);
  useBatchEventsSocket(secondaryProjectId);
  const isOwner = useIsProjectOwner(currentProject ?? null);
  const activeBatches = useMemo(() => {
    if (mode === "review") {
      return (batchList ?? []).filter((b) =>
        ["annotating", "reviewing", "active"].includes(b.status),
      );
    }
    const ownerStatuses = ["draft", "active", "pre_annotated", "annotating", "rejected"];
    const memberStatuses = ["active", "pre_annotated", "annotating", "rejected"];
    if (isOwner || !meUserId || currentProject?.video_collaboration?.enabled) {
      return (batchList ?? []).filter((b) => ownerStatuses.includes(b.status));
    }
    return (batchList ?? [])
      .filter((b) => memberStatuses.includes(b.status))
      .filter((b) => b.annotator_id === meUserId);
  }, [batchList, currentProject?.video_collaboration?.enabled, isOwner, meUserId, mode]);

  const taskListParams = useMemo(
    () => workbenchQueueParams(mode, selectedBatchId),
    [mode, selectedBatchId],
  );
  const deferQueueList = Boolean(
    currentProject?.type_key === "lidar" &&
    requestedTaskId &&
    discussionRequest.status !== "invalid" &&
    !projectSecondaryReady,
  );
  const taskListQuery = useTaskList(deferQueueList ? undefined : routeId, taskListParams);
  const {
    data: taskListData,
    hasNextPage,
    isFetchingNextPage,
    fetchNextPage,
    isLoading: isTaskListLoading,
  } = taskListQuery;
  const taskPages = taskListData?.pages;
  const tasks = useMemo(() => taskPages?.flatMap((p) => p.items) ?? [], [taskPages]);
  const tasksTotal = taskListData?.pages[0]?.total ?? tasks.length;
  const requestedTaskLoaded = Boolean(
    requestedTaskId && tasks.some((t) => t.id === requestedTaskId),
  );
  const shouldLoadDirectTask = Boolean(
    requestedTaskId && !requestedTaskLoaded && discussionRequest.status !== "invalid",
  );
  const directTaskQuery = useTask(shouldLoadDirectTask ? requestedTaskId! : "");
  const directTask =
    shouldLoadDirectTask &&
    directTaskQuery.isSuccess &&
    directTaskQuery.data.id === requestedTaskId &&
    directTaskQuery.data.project_id === projectId
      ? directTaskQuery.data
      : undefined;

  const discussionDraftStore = useDiscussionDraftStore();
  const is3DProject = currentProject?.type_key === "lidar";
  const setExemplarOutputMode = s.setExemplarOutputMode;
  useEffect(() => {
    if (!projectId) return;
    setExemplarOutputMode(resolveInitialOutputMode(projectId, currentProject?.type_key, meUserId));
  }, [projectId, currentProject?.type_key, meUserId, setExemplarOutputMode]);
  const handleSetExemplarOutputMode = useCallback(
    (mode: TextOutputMode) => {
      setExemplarOutputMode(mode);
      if (projectId) writeStoredOutputMode(projectId, mode, meUserId);
    },
    [projectId, meUserId, setExemplarOutputMode],
  );
  const multimodalSurface = getMultimodalActiveSurface(s.canvasView);
  const multimodalCameraRole = getMultimodalCameraRole(s.canvasView);
  const isCamera2DActive = is3DProject && multimodalSurface === "camera-2d";
  const hasEnabledCamera2DUnits = useMemo(
    () => hasEnabledCamera2DToolUnits(currentProject?.tool_bindings),
    [currentProject?.tool_bindings],
  );
  const firstEnabledCamera2DUnit = useMemo<ToolUnitId>(
    () =>
      CAMERA_2D_VECTOR_TOOL_UNIT_IDS.find((unitId) =>
        Boolean(currentProject?.tool_bindings?.[unitId]?.enabled),
      ) ?? "bbox",
    [currentProject?.tool_bindings],
  );
  const camera2DOverrideUnit: ToolUnitId | undefined = isCamera2DActive
    ? s.tool === "select" || s.tool === "hand" || s.tool === "canvas"
      ? firstEnabledCamera2DUnit
      : toolUnitForTool(s.tool)
    : undefined;
  const firstEnabledThreeDUnit = useMemo<ToolUnitId>(
    () =>
      THREE_D_TOOL_UNIT_IDS.find((unitId) =>
        Boolean(currentProject?.tool_bindings?.[unitId]?.enabled),
      ) ?? "lidar_box_3d",
    [currentProject?.tool_bindings],
  );
  const threeDToolUnit: ToolUnitId =
    s.threeDTool === "point-mask"
      ? "point_mask_3d"
      : s.threeDTool === "box"
        ? "lidar_box_3d"
        : firstEnabledThreeDUnit;
  const videoOverrideUnit =
    currentProject?.type_key === "video-track"
      ? (videoToolUnit(s.videoTool) ?? undefined)
      : undefined;
  const toolView = useToolBindings(
    currentProject ?? null,
    s.tool,
    is3DProject ? (isCamera2DActive ? camera2DOverrideUnit : threeDToolUnit) : videoOverrideUnit,
  );
  const setCanvasView = s.setCanvasView;
  useEffect(() => {
    setCanvasView({ mode: "3d" });
  }, [projectId, setCanvasView]);
  const enabledToolUnits = useMemo<Set<string> | null>(() => {
    const tb = currentProject?.tool_bindings;
    if (!tb || Object.keys(tb).length === 0) return null;
    const set = new Set<string>();
    for (const [unit, binding] of Object.entries(tb)) {
      if (binding?.enabled) set.add(unit);
    }
    return set;
  }, [currentProject?.tool_bindings]);
  const isVideoToolEnabled = useCallback(
    (t: VideoTool) => videoToolEnabled(t, currentProject?.tool_bindings),
    [currentProject?.tool_bindings],
  );
  const classes = toolView.classes;
  const classesConfig = toolView.classesConfig;
  void toolView.toolUnitId;
  const editingClassUnit = s.editingClass?.accept?.toolUnitId ?? s.editingClass?.toolUnitId;
  const editingClassClasses = useMemo(() => {
    if (!editingClassUnit) return classes;
    return classesForUnit(currentProject?.tool_bindings, editingClassUnit as ToolUnitId);
  }, [editingClassUnit, currentProject?.tool_bindings, classes]);
  const activeClass = s.activeClass;
  const setActiveClass = s.setActiveClass;
  const tool = s.tool;
  const setTool = s.setTool;
  const videoTool = s.videoTool;
  const setVideoTool = s.setVideoTool;
  const setVideoToolSelection = s.setVideoToolSelection;
  const videoFrameIndex = s.videoFrameIndex;
  const setVideoFrameIndex = s.setVideoFrameIndex;
  useEffect(() => {
    setActiveClassesConfig(classesConfig);
    return () => setActiveClassesConfig(undefined);
  }, [classesConfig]);
  useEffect(() => {
    if (activeClass && classes.length > 0 && !classes.includes(activeClass)) {
      setActiveClass(classes[0] ?? "");
    }
  }, [activeClass, classes, setActiveClass]);
  const openingImageRead = useContext(WorkbenchImageReadContext);
  const currentTaskId = s.currentTaskId;
  const setCurrentTaskId = s.setCurrentTaskId;
  const setSelectedId = s.setSelectedId;
  const [imageViewport] = useState(createImageViewportStore);
  const setVp = imageViewport.setState;
  const [fitTick, setFitTick] = useState(0);
  const cursorStore = useMemo(() => createWorkbenchCursorStore(), []);
  useEffect(() => () => cursorStore.dispose(), [cursorStore]);
  const setCursor = cursorStore.setCursor;
  const [showHotkeys, setShowHotkeys] = useState(false);
  const [workbenchSettingsOpen, setWorkbenchSettingsOpen] = useState(false);
  const workspaceCommands = useRef<WorkbenchWorkspaceCommands>(null);
  const [stageGeom, setStageGeom] = useState<{
    imgW: number;
    imgH: number;
    vpSize: { w: number; h: number };
  }>({ imgW: 0, imgH: 0, vpSize: { w: 0, h: 0 } });
  const { recent: recentClasses, record: recordRecentClass } = useRecentClasses(
    routeId,
    s.workbenchConfig.common.recentClassesLimit,
  );

  const [debouncedConf, setDebouncedConf] = useState(s.confThreshold);
  useEffect(() => {
    const t = setTimeout(() => setDebouncedConf(s.confThreshold), 300);
    return () => clearTimeout(t);
  }, [s.confThreshold]);

  const retainedTaskRef = useRef<{
    owner: string | null;
    projectId: string | undefined;
    task: TaskResponse | undefined;
  }>({ owner: null, projectId: undefined, task: undefined });
  if (
    retainedTaskRef.current.owner !== currentOwnerKey ||
    retainedTaskRef.current.projectId !== projectId
  ) {
    retainedTaskRef.current = { owner: currentOwnerKey, projectId, task: undefined };
  }

  const resolvedTask: TaskResponse | undefined = useMemo(() => {
    if (!projectId) return undefined;
    const loaded = tasks.find((t) => t.id === currentTaskId);
    if (loaded) return loaded;
    if (pendingDiscussionTaskSwitch && currentTaskId) {
      const admitted = queryClient.getQueryData<TaskResponse>(["task", currentTaskId]);
      return admitted?.project_id === projectId ? admitted : undefined;
    }
    if (directTask) return directTask;
    if (requestedTaskId) return undefined;
    return tasks[0];
  }, [
    tasks,
    currentTaskId,
    requestedTaskId,
    directTask,
    pendingDiscussionTaskSwitch,
    queryClient,
    projectId,
  ]);
  if (resolvedTask && projectId) {
    retainedTaskRef.current = { owner: currentOwnerKey, projectId, task: resolvedTask };
  }
  const hasRetainedTask = Boolean(
    projectId &&
    retainedTaskRef.current.owner === currentOwnerKey &&
    retainedTaskRef.current.projectId === projectId &&
    retainedTaskRef.current.task,
  );
  const directTaskTransitioning = Boolean(
    hasRetainedTask &&
    shouldLoadDirectTask &&
    directTaskQuery.isLoading &&
    !directTaskQuery.isError &&
    discussionRequest.status !== "invalid",
  );
  const task: TaskResponse | undefined =
    resolvedTask ?? (directTaskTransitioning ? retainedTaskRef.current.task : undefined);
  const taskId = task?.id;
  const currentTaskIdRef = useRef(taskId);
  currentTaskIdRef.current = taskId;
  const navigationIdentityRef = useRef({
    currentTaskId,
    requestedTaskId,
    resolvedTaskId: taskId ?? null,
  });
  navigationIdentityRef.current = {
    currentTaskId,
    requestedTaskId,
    resolvedTaskId: taskId ?? null,
  };
  const taskIdx = tasks.findIndex((t) => t.id === taskId);
  const [scenePlaybackActive, setScenePlaybackActive] = useState(false);
  const [sceneHeaderContext, setSceneHeaderContextState] = useState<SceneHeaderContext | null>(
    null,
  );
  const setSceneHeaderContext = useCallback((next: SceneHeaderContext | null) => {
    setSceneHeaderContextState((prev) => {
      if (prev === next) return prev;
      if (
        prev &&
        next &&
        prev.sceneId === next.sceneId &&
        prev.sceneName === next.sceneName &&
        prev.currentFrame === next.currentFrame &&
        prev.frameCount === next.frameCount
      ) {
        return prev;
      }
      return next;
    });
  }, []);
  const [sceneTimelineSnapshot, setSceneTimelineSnapshot] = useState<SceneTimelineSnapshot | null>(
    null,
  );
  const sceneTrackRegistryRef = useRef<{ sceneId: string | null; map: Map<string, number> }>({
    sceneId: null,
    map: new Map(),
  });
  const [threeDHistoryBridge, setThreeDHistoryBridge] = useState<ThreeDHistoryBridge | null>(null);
  const [threeDTrackActionsBridge, setThreeDTrackActionsBridge] =
    useState<ThreeDTrackActionsBridge | null>(null);
  const [multimodalBridge, setMultimodalBridge] = useState<MultimodalWorkbenchBridge | null>(null);
  const [threeDSelectionCard, setThreeDSelectionCard] = useState<ThreeDSelectionCardModel | null>(
    null,
  );
  const [trackWorkbenchRequest, setTrackWorkbenchRequest] = useState<TrackWorkbenchRequest | null>(
    null,
  );
  const openTrackWorkbench = useCallback((request?: TrackWorkbenchOpenRequest) => {
    setTrackWorkbenchRequest((prev) => ({
      id: (prev?.id ?? 0) + 1,
      view: request?.view ?? "propagate",
      trackOperation: request?.trackOperation,
    }));
    workspaceCommands.current?.show("track-workbench");
  }, []);
  const [threeDViewportStatus, setThreeDViewportStatusState] =
    useState<ThreeDViewportStatusProps | null>(null);
  const setThreeDViewportStatus = useCallback((next: ThreeDViewportStatusProps | null) => {
    setThreeDViewportStatusState((prev) => {
      if (prev === next) return prev;
      if (
        prev &&
        next &&
        prev.taskId === next.taskId &&
        prev.activePointCloudUrl === next.activePointCloudUrl &&
        prev.loadedPointCloudUrl === next.loadedPointCloudUrl &&
        prev.rendererStatus === next.rendererStatus &&
        prev.rendererError === next.rendererError &&
        prev.stats === next.stats &&
        prev.colorizing === next.colorizing &&
        prev.manifestLoading === next.manifestLoading &&
        prev.pointCloudLoading === next.pointCloudLoading &&
        prev.boxCount === next.boxCount &&
        prev.pointMaskCount === next.pointMaskCount &&
        prev.measurementCount === next.measurementCount &&
        prev.neighborCulledCount === next.neighborCulledCount &&
        prev.neighborMovedCount === next.neighborMovedCount &&
        prev.selectedSummary === next.selectedSummary
      ) {
        return prev;
      }
      return next;
    });
  }, []);
  const imagePlaybackToggleRef = useRef<(() => void) | null>(null);
  const handleImagePlaybackToggleChange = useCallback((toggle: (() => void) | null) => {
    imagePlaybackToggleRef.current = toggle;
  }, []);
  const handleToggleImageScenePlayback = useCallback(() => {
    imagePlaybackToggleRef.current?.();
  }, []);
  const settledTaskIdRef = useRef<string | undefined>(taskId);
  if (!scenePlaybackActive) settledTaskIdRef.current = taskId;
  const sidePanelTaskId = scenePlaybackActive ? settledTaskIdRef.current : taskId;
  const scenePlaybackRef = useRef(false);
  const scenePropagationPendingRef = useRef(false);
  const [scenePropagationPending, setScenePropagationPending] = useState(false);
  const pendingWorkbenchWrites = useIsMutating();
  const pendingAnnotationWrites = useIsMutating({ mutationKey: ["annotation-write", taskId] });
  const setScenePlayback = useCallback(
    (active: boolean) => {
      if (active && (queryClient.isMutating() > 0 || scenePropagationPendingRef.current)) return;
      scenePlaybackRef.current = active;
      setScenePlaybackActive(active);
    },
    [queryClient],
  );
  const imageWidth = task?.image_width ?? null;
  const imageHeight = task?.image_height ?? null;
  const fileUrl = task?.file_url ?? null;
  const imageMediaKey = task?.dataset_item_id ?? task?.id ?? null;
  const blurhash = task?.blurhash ?? null;
  const thumbnailUrl = task?.thumbnail_url ?? null;
  const {
    reviewClaim,
    image: {
      source: workbenchImageSource,
      verifiedSha256,
      contentPending: imageReadPending,
      retry: retryWorkbenchImagePyramid,
      contentBlockedReason,
      contentBlockedDetail,
    },
  } = useWorkbenchTaskImage({
    task,
    requestedTaskId: currentTaskId ?? requestedTaskId,
    review: mode === "review" && !scenePlaybackActive,
  });
  const workbenchImagePreview = workbenchImagePreviewUrl(workbenchImageSource);
  const isVideoTask = task?.file_type === "video" || currentProject?.type_key === "video-track";
  const stageKind = currentProject?.type_key === "lidar" ? "3d" : isVideoTask ? "video" : "image";
  useEffect(() => {
    if (stageKind === "image" && taskId && workbenchImageSource && !imageReadPending) {
      markWorkbenchPrimaryAssetReady(taskId);
    }
  }, [stageKind, taskId, workbenchImageSource, imageReadPending]);
  useEffect(() => {
    const identityTaskId = taskId ?? currentTaskId ?? requestedTaskId;
    if (!identityTaskId || stageKind !== "3d") return;
    const generation =
      pointCloudNavigationGenerationForTask(identityTaskId) ??
      ensurePointCloudNavigationGeneration(identityTaskId, "shell");
    publishPointCloudNavigationTrace({
      source: "shell",
      type: "identity",
      generation,
      taskId: identityTaskId,
      currentTaskId,
      requestedTaskId,
      resolvedTaskId: taskId ?? null,
      status:
        currentTaskId === requestedTaskId && taskId === requestedTaskId
          ? "aligned"
          : "transitioning",
      pending: directTaskQuery.isFetching,
    });
  }, [currentTaskId, directTaskQuery.isFetching, requestedTaskId, stageKind, taskId]);
  const maskCapabilities = useMaskCapabilities(
    sidePanelTaskId,
    secondaryReady && !!sidePanelTaskId && !isVideoTask && stageKind !== "3d",
  );
  const imageMaskSizeSupported =
    !imageWidth || !imageHeight || !maskCapabilities.data
      ? true
      : imageWidth <= maskCapabilities.data.max_dimension &&
        imageHeight <= maskCapabilities.data.max_dimension &&
        imageWidth * imageHeight <= maskCapabilities.data.max_pixels;
  const imageMaskSizeDisabledReason =
    imageWidth && imageHeight && maskCapabilities.data && !imageMaskSizeSupported
      ? `当前图片 ${imageWidth}×${imageHeight} 超过 Mask 上限（单边 ${maskCapabilities.data.max_dimension}、总像素 ${maskCapabilities.data.max_pixels.toLocaleString("zh-CN")}）`
      : undefined;
  const imageMaskPersistenceMode: "native" | "legacy" | "blocked" = !imageMaskSizeSupported
    ? "blocked"
    : maskCapabilities.data?.write_enabled === true
      ? "native"
      : maskCapabilities.data?.legacy_polygon_commit_enabled === true
        ? "legacy"
        : "blocked";
  const videoDomain = useWorkbenchVideoDomain({
    mode,
    taskId,
    currentTaskIdRef,
    isVideoTask,
    currentProject,
    videoTool,
    videoFrameIndex,
    setVideoFrameIndex,
    setSelectedId,
    replaceSelected: s.replaceSelected,
    setVideoTool,
    setVideoToolSelection,
    isVideoToolEnabled,
    workspaceCommands,
    trackerUnavailableReason,
    notifyAiUnavailable,
  });
  const {
    videoManifest,
    videoSegmentsQuery,
    videoCollaborationEnabled,
    videoCollaborationResolved,
    activeVideoSegmentId,
    activeVideoSegment,
    chapterDraftArmed,
    videoBatchTracks,
    setVideoBatchTracks,
    handleTimelineRangeSelect,
    handleResizeChapter,
    trackerJobs,
    requestVideoSeedToolRef,
    seedCollection,
    videoFrameCount,
    videoFps,
    samplingStep,
    samplingActive,
    qualityPreviewAnnotations,
  } = videoDomain;
  const {
    seedCollecting,
    dialog: propagateDialog,
    collectPoint,
    collectBox,
    openDialog: openPropagateDialog,
    closeDialog: closePropagateDialog,
  } = seedCollection;
  const resetVideoStageUi = s.resetVideoStageUi;

  useEffect(() => {
    resetVideoStageUi();
    workspaceCommands.current?.hide("ai-task");
    closePropagateDialog();
    const pend = pendingCrossFrameSelectRef.current;
    if (pend && pend.taskId !== taskId) {
      pendingCrossFrameSelectRef.current = null;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [closePropagateDialog, taskId, resetVideoStageUi]);

  const discussionTaskAvailable =
    !!projectId &&
    discussionRequest.status === "valid" &&
    (directTask?.id === discussionRequest.taskId ||
      tasks.some((item) => item.id === discussionRequest.taskId));
  const discussionTaskError =
    discussionRequest.status !== "valid" || !shouldLoadDirectTask || !projectId
      ? null
      : directTaskQuery.data && directTaskQuery.data.project_id !== projectId
        ? "讨论目标不属于当前项目"
        : directTaskQuery.isError
          ? "讨论所在任务已删除、不可访问或暂时无法读取"
          : null;
  const { selectTask, handleSelectBatch, navigateFromNotification } = useWorkbenchTaskNavigation({
    mode,
    projectId,
    is3DProject,
    meUserId,
    tasks,
    taskId,
    currentTaskId,
    requestedTaskId,
    directTask,
    selectedBatchId,
    setSelectedBatchId,
    setCurrentTaskId,
    setSelectedId,
    setScenePlayback,
    openingImageRead,
    discussionRequest,
    discussionTaskAvailable,
    location,
    navigate,
    updateUrl,
    taskNavigationScheduler,
    navigationIdentityRef,
    cancelVideoIssueNavigationRef,
    videoLeaveGuardRef,
    maskNavigationGuardRef,
  });

  useEffect(() => {
    if (classes.length > 0) {
      const fallback = recentClasses.find((c) => classes.includes(c)) ?? classes[0];
      s.setActiveClass(fallback);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  const annotationSegmentId = videoCollaborationEnabled ? activeVideoSegmentId : null;
  const includeCameraMembersForTask = stageKind === "3d";
  const annotationQueryKey = useMemo(
    () => buildAnnotationQueryKey(taskId, annotationSegmentId, includeCameraMembersForTask),
    [annotationSegmentId, includeCameraMembersForTask, taskId],
  );
  const latestAnnotationQueryKey = useRef(annotationQueryKey);
  latestAnnotationQueryKey.current = annotationQueryKey;
  const {
    data: scopedAnnotationsData,
    refetch: refetchAnnotations,
    isSuccess: annotationsReady,
  } = useAnnotations(
    taskId,
    videoCollaborationEnabled ? activeVideoSegmentId : null,
    videoAnnotationQueriesEnabled(
      isVideoTask,
      videoSegmentsQuery.isSuccess,
      videoCollaborationEnabled,
      activeVideoSegmentId,
    ),
    { includeCameraMembers: includeCameraMembersForTask },
  );
  const unscopedAnnotationsData = qualityPreviewAnnotations ?? scopedAnnotationsData;
  const allTaskAnnotations = useMemo(
    () => annotationsForTask(unscopedAnnotationsData, taskId),
    [taskId, unscopedAnnotationsData],
  );
  const annotationsData = useMemo(() => {
    const forTask = allTaskAnnotations;
    if (!forTask || stageKind !== "3d") return forTask;
    if (isCamera2DActive && multimodalCameraRole) {
      return forTask.filter((ann) => ann.sensor_role === multimodalCameraRole);
    }
    return forTask.filter((ann) => ann.sensor_role == null || ann.sensor_role === "");
  }, [allTaskAnnotations, isCamera2DActive, multimodalCameraRole, stageKind]);
  const annotationsRef = useRef<AnnotationResponse[]>([]);
  annotationsRef.current = annotationsData ?? [];
  const activeSceneId = sceneTimelineSnapshot?.sceneId ?? sceneHeaderContext?.sceneId ?? null;
  const currentSceneMode =
    Boolean(activeSceneId) &&
    (stageKind === "image" || (is3DProject && !!currentProject?.scene_mode));
  const lidarScopes = useMemo(
    () =>
      is3DProject
        ? lidarToolScopes(
            currentProject?.tool_bindings,
            !!currentProject?.scene_mode,
            activeSceneId,
            s.threeDTemporalScope,
            s.camera2DTemporalScope,
          )
        : null,
    [
      activeSceneId,
      currentProject?.scene_mode,
      currentProject?.tool_bindings,
      is3DProject,
      s.camera2DTemporalScope,
      s.threeDTemporalScope,
    ],
  );
  const activeSceneTemporalScope = lidarScopes
    ? isCamera2DActive
      ? lidarScopes.camera
      : lidarScopes.threeD
    : s.imageSceneTemporalScope;
  const canSwitchScope = lidarScopes
    ? isCamera2DActive
      ? lidarScopes.canSwitchCamera
      : lidarScopes.canSwitchThreeD
    : currentSceneMode;
  const setActiveSceneTemporalScope = !canSwitchScope
    ? undefined
    : isCamera2DActive
      ? s.setCamera2DTemporalScope
      : is3DProject
        ? s.setThreeDTemporalScope
        : s.setImageSceneTemporalScope;
  const currentToolForCamera2D = s.tool;
  const setToolForCamera2D = s.setTool;
  useEffect(() => {
    if (!isCamera2DActive || currentToolForCamera2D === "select") return;
    if (
      !CAMERA_2D_VECTOR_TOOLS.has(currentToolForCamera2D) ||
      !lidarScopes?.cameraUnits.has(toolUnitForTool(currentToolForCamera2D))
    ) {
      setToolForCamera2D("select");
    }
  }, [currentToolForCamera2D, isCamera2DActive, lidarScopes, setToolForCamera2D]);

  useEffect(() => {
    if (!activeSceneId) {
      if (s.stickySceneTrack !== null) s.setStickySceneTrack(null);
      return;
    }
    if (s.stickySceneTrack && s.stickySceneTrack.sceneId !== activeSceneId) {
      s.setStickySceneTrack(null);
    }
  }, [activeSceneId, s]);

  const activeStickySceneTrack = useMemo(() => {
    if (!currentSceneMode || activeSceneTemporalScope !== "track") return null;
    const sticky = s.stickySceneTrack;
    if (!sticky || sticky.sceneId !== activeSceneId) return null;
    const expectedOwnerRole = stageKind === "3d" && isCamera2DActive ? multimodalCameraRole : null;
    if ((sticky.ownerSensorRole ?? null) !== expectedOwnerRole) return null;
    const existsOnCurrentFrame = (annotationsData ?? []).some(
      (ann) =>
        ann.is_active !== false &&
        (ann.track_id === sticky.trackId ||
          (sticky.sceneTrackId != null && ann.scene_track_id === sticky.sceneTrackId)),
    );
    return existsOnCurrentFrame ? null : sticky;
  }, [
    activeSceneId,
    activeSceneTemporalScope,
    annotationsData,
    currentSceneMode,
    isCamera2DActive,
    multimodalCameraRole,
    s.stickySceneTrack,
    stageKind,
  ]);

  useEffect(() => {
    if (!currentSceneMode || mode === "review") return;
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (
        setActiveSceneTemporalScope &&
        event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === "t"
      ) {
        event.preventDefault();
        setActiveSceneTemporalScope(activeSceneTemporalScope === "track" ? "frame" : "track");
        return;
      }
      if (
        event.key === "Escape" &&
        !event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.shiftKey &&
        activeStickySceneTrack &&
        !s.pendingDrawing &&
        !s.editingClass &&
        !s.selectedId
      ) {
        s.setStickySceneTrack(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    activeSceneTemporalScope,
    activeStickySceneTrack,
    currentSceneMode,
    mode,
    s,
    setActiveSceneTemporalScope,
  ]);
  const { pendingGeomMap, markPendingGeom, clearPendingGeom } = usePendingGeom(annotationsData);
  const [hideOrphanAnnotations, setHideOrphanAnnotations] = useState(false);
  const { hidden: secondaryBarHidden, setHidden: setSecondaryBarHidden } =
    useSecondaryBarHiddenPref();
  const projectClassNames = useMemo(
    () => (currentProject ? new Set(Object.keys(currentProject.classes_config ?? {})) : null),
    [currentProject],
  );
  const orphanAnnotationIds = useMemo(() => {
    const source = stageKind === "3d" ? (allTaskAnnotations ?? []) : (annotationsData ?? []);
    return new Set(
      source
        .filter(
          (ann) =>
            projectClassNames != null &&
            ann.class_name !== UNKNOWN_CLASS &&
            !projectClassNames.has(ann.class_name),
        )
        .map((ann) => ann.id),
    );
  }, [allTaskAnnotations, annotationsData, projectClassNames, stageKind]);
  const visibleAnnotationsData = useMemo(
    () =>
      hideOrphanAnnotations
        ? (annotationsData ?? []).filter((ann) => !orphanAnnotationIds.has(ann.id))
        : (annotationsData ?? []),
    [annotationsData, hideOrphanAnnotations, orphanAnnotationIds],
  );
  const allVisibleTaskAnnotations = useMemo(
    () =>
      stageKind === "3d"
        ? hideOrphanAnnotations
          ? (allTaskAnnotations ?? []).filter((ann) => !orphanAnnotationIds.has(ann.id))
          : (allTaskAnnotations ?? [])
        : visibleAnnotationsData,
    [
      allTaskAnnotations,
      hideOrphanAnnotations,
      orphanAnnotationIds,
      stageKind,
      visibleAnnotationsData,
    ],
  );
  const visibleAnnotationIds = useMemo(
    () => new Set(visibleAnnotationsData.map((annotation) => annotation.id)),
    [visibleAnnotationsData],
  );
  const selectedIdsForOrphanFilter = s.selectedIds;
  const replaceSelectedForOrphanFilter = s.replaceSelected;

  useEffect(() => {
    if (!hideOrphanAnnotations || selectedIdsForOrphanFilter.length === 0) return;
    const nextSelectedIds = selectedIdsForOrphanFilter.filter((id) => !orphanAnnotationIds.has(id));
    if (nextSelectedIds.length !== selectedIdsForOrphanFilter.length) {
      replaceSelectedForOrphanFilter(nextSelectedIds);
    }
  }, [
    hideOrphanAnnotations,
    orphanAnnotationIds,
    replaceSelectedForOrphanFilter,
    selectedIdsForOrphanFilter,
  ]);

  useWorkbenchTaskSample(taskId, annotationsReady ? annotationsData : undefined);

  useEffect(() => {
    const pend = pendingCrossFrameSelectRef.current;
    if (!pend || currentTaskId !== pend.taskId) return;
    const candidates =
      stageKind === "3d" ? (allTaskAnnotations ?? annotationsData ?? []) : (annotationsData ?? []);
    if (candidates.some((a) => a.id === pend.annotationId)) {
      setSelectedId(pend.annotationId);
      pendingCrossFrameSelectRef.current = null;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allTaskAnnotations, annotationsData, currentTaskId, setSelectedId, stageKind]);

  const urlFocusHydratedRef = useRef(false);

  useEffect(() => {
    if (discussionRequest.status !== "none") return;
    if (urlFocusHydratedRef.current) return;
    if (!taskId || (requestedTaskId && taskId !== requestedTaskId)) return;
    if (isVideoTask && requestedFrameIndex !== null) {
      const maxFrame = Math.max(0, videoFrameCount - 1);
      setVideoFrameIndex(Math.min(requestedFrameIndex, maxFrame));
    }
    if (!requestedFocusId && !requestedTrackId) {
      urlFocusHydratedRef.current = true;
      return;
    }
    const target = (annotationsData ?? []).find(
      (annotation) =>
        annotation.id === requestedFocusId ||
        (requestedTrackId && annotation.track_id === requestedTrackId),
    );
    if (target) {
      setSelectedId(target.id);
      urlFocusHydratedRef.current = true;
    }
  }, [
    discussionRequest.status,
    annotationsData,
    isVideoTask,
    requestedFocusId,
    requestedFrameIndex,
    requestedTaskId,
    requestedTrackId,
    setSelectedId,
    setVideoFrameIndex,
    taskId,
    videoFrameCount,
  ]);

  useEffect(() => {
    if (!isVideoTask) return;
    const onKey = (e: KeyboardEvent) => {
      if (isWorkbenchInteractionBlocked(e)) return;
      if (e.key !== "T" || !e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return;
      const active = document.activeElement;
      if (active instanceof HTMLElement) {
        const tag = active.tagName.toLowerCase();
        if (tag === "input" || tag === "textarea" || active.isContentEditable) return;
      }
      const sel = annotationsRef.current.find((ann) => ann.id === s.selectedId);
      if (!sel || (!isVideoTrack(sel) && !isVideoMaskTrack(sel))) return;
      e.preventDefault();
      openPropagateDialog(sel);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isVideoTask, s.selectedId, openPropagateDialog]);
  const predictionsInfinite = usePredictions(sidePanelTaskId, undefined, debouncedConf);
  const predictionsData = useMemo(
    () => predictionsInfinite.data?.pages.flatMap((p) => p.items) ?? [],
    [predictionsInfinite.data?.pages],
  );

  const occludedKeys = useMemo(() => {
    const keys = new Set<string>();
    const tb = currentProject?.tool_bindings ?? {};
    for (const binding of Object.values(tb)) {
      for (const k of collectOccludedKeys(binding?.attribute_schema?.fields ?? [])) {
        keys.add(k);
      }
    }
    return keys;
  }, [currentProject]);

  const userBoxes = useMemo(
    () =>
      visibleAnnotationsData
        .filter((ann) => shouldShowInManualAnnotationSection(ann, isVideoTask))
        .map((a) => annotationToBox(a, occludedKeys)),
    [visibleAnnotationsData, isVideoTask, occludedKeys],
  );
  const inspectorUserBoxes = useMemo(() => {
    if (stageKind === "3d" && multimodalBridge && multimodalBridge.cameras.length > 0) {
      return allVisibleTaskAnnotations.map((a) => annotationToBox(a, occludedKeys));
    }
    return userBoxes;
  }, [allVisibleTaskAnnotations, multimodalBridge, occludedKeys, stageKind, userBoxes]);
  const rasterMaskSelectedIds = useMemo(
    () => new Set(s.selectedIds.length > 0 ? s.selectedIds : s.selectedId ? [s.selectedId] : []),
    [s.selectedId, s.selectedIds],
  );
  const rasterResources = useRasterResourceCoordinator({ taskId });
  const rasterMaskWorkerPool = useRasterMaskWorkerPool(taskId, rasterResources);

  const taskAiMeta = useMemo(() => {
    if (predictionsData.length === 0)
      return { totalCost: 0, avgMs: null as number | null, count: 0 };
    let totalCost = 0;
    let msSum = 0;
    let msCount = 0;
    for (const p of predictionsData) {
      if (p.total_cost != null) totalCost += p.total_cost;
      if (p.inference_time_ms != null) {
        msSum += p.inference_time_ms;
        msCount += 1;
      }
    }
    return {
      totalCost,
      avgMs: msCount > 0 ? Math.round(msSum / msCount) : null,
      count: predictionsData.length,
    };
  }, [predictionsData]);

  const createAnnotation = useCreateAnnotation(taskId, annotationSegmentId, {
    includeCameraMembers: includeCameraMembersForTask,
  });
  const deleteAnnotationMut = useDeleteAnnotation(taskId, annotationSegmentId, {
    includeCameraMembers: includeCameraMembersForTask,
  });
  const conflictCbRef = useRef<(annotationId: string, version: number) => void>(() => {});
  const updateAnnotationMut = useUpdateAnnotation(
    taskId,
    (...args) => conflictCbRef.current(...args),
    clearPendingGeom,
    annotationSegmentId,
    { includeCameraMembers: includeCameraMembersForTask },
  );
  const bulkUpdateMut = useAnnotationBulkUpdate(taskId ?? "");

  const videoControlsRef = useRef<VideoStageControls | null>(null);
  const requestIssueFrameRef = useRef<ReturnType<typeof useVideoToolCommands>["requestFrameReady"]>(
    async (frameIndex) => ({ status: "unavailable", frameIndex, source: null }),
  );
  const videoIssueNavigation = useVideoIssueNavigation({
    projectId,
    taskId,
    requestedTaskId,
    annotationsReady,
    annotations: annotationsData ?? [],
    frameCount: videoFrameCount,
    controlsRef: videoControlsRef,
    selectTask: (id, signal) => selectTask(id, { signal, issueRestore: true }),
    seekFrame: (frame, isRelevant) => requestIssueFrameRef.current(frame, isRelevant),
    selectObject: s.setSelectedId,
    cacheTargetTask: (target) => queryClient.setQueryData(["task", target.id], target),
  });
  cancelVideoIssueNavigationRef.current = videoIssueNavigation.cancel;
  const issuePins = useIssuePins({
    projectId: secondaryProjectId,
    taskId: secondaryReady ? sidePanelTaskId : undefined,
    stageGeom,
    setVp,
    isVideoTask,
    pauseVideoPlayback: () => videoControlsRef.current?.pausePlayback({ snapToGrid: false }),
    seekVideoFrameReady: (frame, isRelevant) => requestIssueFrameRef.current(frame, isRelevant),
    navigateVideoIssue: videoIssueNavigation.navigate,
    onCreateIntent: videoIssueNavigation.cancel,
    captureVideoContext: (frame) => {
      const view = videoControlsRef.current?.captureIssueView?.();
      if (!view || view.taskId !== taskId || view.frameIndex !== frame) return null;
      const object = annotationsRef.current.find(
        (annotation) => annotation.id === s.selectedId && annotation.is_active,
      );
      return {
        maxFrame: Math.max(0, videoFrameCount - 1),
        ...(object ? { annotationId: object.id, annotationLabel: object.class_name } : {}),
        videoContext: {
          schema_version: 1,
          viewport: { ...view.viewport },
          timeline_window: { ...view.timeline_window },
          ...(object?.track_id ? { track_id: object.track_id } : {}),
          ...(object?.version ? { annotation_version: object.version } : {}),
        },
      };
    },
    captureImageContext: () => {
      if (
        stageKind !== "image" ||
        !projectId ||
        !taskId ||
        !meUserId ||
        !isCurrentAuthOwner(meUserId) ||
        s.selectedIds.length !== 1
      )
        return null;
      const object = annotationsRef.current.find(
        (annotation) =>
          annotation.id === s.selectedId &&
          annotation.task_id === taskId &&
          annotation.is_active &&
          !annotation.is_hidden,
      );
      return object ? { annotationId: object.id, annotationLabel: object.class_name } : null;
    },
    selectImageAnnotation: async (annotationId, isCurrent) => {
      if (
        stageKind !== "image" ||
        !projectId ||
        !taskId ||
        !meUserId ||
        !isCurrentAuthOwner(meUserId) ||
        !isCurrent()
      )
        return false;
      if (!(await maskNavigationGuardRef.current())) return false;
      if (!isCurrent() || !isCurrentAuthOwner(meUserId) || currentTaskIdRef.current !== taskId)
        return false;
      if (
        !annotationsRef.current.some(
          (item) =>
            item.id === annotationId &&
            item.task_id === taskId &&
            item.is_active &&
            !item.is_hidden,
        )
      )
        return true;
      s.setSelectedId(annotationId);
      return true;
    },
  });
  const issueNavigation =
    videoIssueNavigation.navigation.status !== "idle"
      ? videoIssueNavigation.navigation
      : issuePins.issueNavigation;
  const retryIssueNavigation =
    videoIssueNavigation.navigation.status !== "idle"
      ? videoIssueNavigation.retry
      : issuePins.retryIssueNavigation;
  const cancelVideoIssueNavigation = videoIssueNavigation.cancel;
  const { closeIssueCreate, onSeekIssueFrame: seekIssueFrame } = issuePins;
  const issueItems = issuePins.issuesQuery.data?.items;
  const onSeekIssueFrame = useCallback(
    async (frame: number) => {
      const issue = issueItems?.find(
        (item) => item.anchor_position?.frame === frame && item.anchor_type === "pixel",
      );
      if (issue) {
        closeIssueCreate();
        useActiveIssueStore.getState().focusIssue(issue);
      } else {
        cancelVideoIssueNavigation();
        await seekIssueFrame(frame);
      }
    },
    [issueItems, closeIssueCreate, cancelVideoIssueNavigation, seekIssueFrame],
  );
  const submitTaskMut = useSubmitTask();
  const {
    progress: preannotationProgress,
    connection: preannotationConn,
    retries: preannotationRetries,
  } = usePreannotationProgress(secondaryProjectId);
  const sceneMayEdit =
    mode === "annotate" && !!task && task.status !== "review" && task.status !== "completed";
  const taskLockPhaseAllowed = canAcquireWorkbenchTaskLock(mode, task?.status, projectWriteBlocked);
  const {
    lockError,
    lockConflict,
    remainingMs,
    lock: taskLock,
    isLocked: taskLockReady,
    releaseForPhaseTransition: releaseTaskLock,
    resumeAfterPhaseTransitionFailure: resumeTaskLock,
  } = useTaskLock(
    taskId,
    taskLockPhaseAllowed &&
      videoCollaborationResolved &&
      !videoCollaborationEnabled &&
      !scenePlaybackActive &&
      (stageKind !== "3d" || sceneMayEdit),
  );
  const sceneWriteBlocked =
    (stageKind === "3d" && (scenePlaybackActive || !sceneMayEdit || !taskLockReady)) ||
    (stageKind === "image" && scenePlaybackActive);
  useEffect(() => {
    if (stageKind !== "3d" && stageKind !== "image") setScenePlayback(false);
  }, [setScenePlayback, stageKind]);
  const navigateScenePreview = useCallback(
    (targetTaskId: string) => selectTask(targetTaskId, { scenePreview: true }),
    [selectTask],
  );
  const lastPreannotateStatusRef = useRef<string | null>(null);
  useEffect(() => {
    const status = preannotationProgress?.status ?? null;
    if (status === "completed" && lastPreannotateStatusRef.current !== "completed" && taskId) {
      queryClient.invalidateQueries({ queryKey: ["predictions", taskId] });
    }
    lastPreannotateStatusRef.current = status;
  }, [preannotationProgress?.status, taskId, queryClient]);

  const navigateToCrossFrameTask = useCallback(
    (targetTaskId: string): Promise<boolean> => {
      const nav = resolveCrossFrameNavigation(
        tasks.map((t) => t.id),
        targetTaskId,
      );
      return selectTask(nav.taskId);
    },
    [tasks, selectTask],
  );
  const getCrossFrameSensorOptions = useCallback(
    () =>
      stageKind === "3d" && isCamera2DActive && multimodalCameraRole
        ? { sensor_scope: "camera" as const, sensor_role: multimodalCameraRole }
        : undefined,
    [isCamera2DActive, multimodalCameraRole, stageKind],
  );
  const {
    pendingCrossFrameSelectRef,
    crossFramePropagate: propagateSceneFrame,
    crossFramePropagateBatch: propagateSceneBatch,
    crossFramePropagateToTask: propagateSceneToTask,
    crossFrameInterpolate: interpolateScene,
  } = usePredictionPropagation({
    taskId,
    selectedId: s.selectedId,
    navigateToCrossFrameTask,
    pushToast,
    queryClient,
    getSensorOptions: getCrossFrameSensorOptions,
  });

  const runSceneWrite = useCallback(
    async (write: () => Promise<void>) => {
      if (scenePlaybackRef.current) {
        setScenePlayback(false);
        return;
      }
      if (sceneWriteBlocked || scenePropagationPendingRef.current) return;
      scenePropagationPendingRef.current = true;
      setScenePropagationPending(true);
      try {
        await write();
      } finally {
        scenePropagationPendingRef.current = false;
        setScenePropagationPending(false);
      }
    },
    [sceneWriteBlocked, setScenePlayback],
  );
  const crossFramePropagate = useCallback(
    (direction: "next" | "prev") => runSceneWrite(() => propagateSceneFrame(direction)),
    [propagateSceneFrame, runSceneWrite],
  );
  const crossFramePropagateBatch = useCallback(
    (direction: "next" | "prev") => runSceneWrite(() => propagateSceneBatch(direction)),
    [propagateSceneBatch, runSceneWrite],
  );
  const crossFramePropagateToTask = useCallback(
    (target: string, frame: number) => runSceneWrite(() => propagateSceneToTask(target, frame)),
    [propagateSceneToTask, runSceneWrite],
  );
  const crossFrameInterpolate = useCallback(
    (track: string, target: string) => runSceneWrite(() => interpolateScene(track, target)),
    [interpolateScene, runSceneWrite],
  );

  const maskQcAiCandidateRef = useRef<MaskQcLocalAiCandidate | null>(null);
  const getMaskQcTrackerCandidates = useCallback(
    (issue: MaskQcIssue, targetFrame: number): MaskQcTrackerCandidate[] =>
      collectMaskQcTrackerCandidates(issue, targetFrame, trackerJobs.candidates, trackerJobs.jobs),
    [trackerJobs.candidates, trackerJobs.jobs],
  );
  const maskQcReview = useMaskQcReview({
    enabled: mode === "review",
    taskId,
    annotations: annotationsData,
    annotationsReady,
    visibleAnnotationIds,
    selectedId: s.selectedId,
    isVideoTask,
    videoManifestReady:
      !isVideoTask ||
      (videoManifest.isSuccess &&
        videoManifest.data?.task_id === taskId &&
        (videoManifest.data?.metadata.frame_count ?? 0) > 0),
    frameIndex: s.videoFrameIndex,
    stageGeom,
    workerPool: rasterMaskWorkerPool,
    getAiCandidate: () => maskQcAiCandidateRef.current,
    getTrackerCandidates: getMaskQcTrackerCandidates,
    videoControlsRef,
    selectTask,
    setSelectedId,
    setFrameIndex: s.setVideoFrameIndex,
    setVp,
  });
  const maskCompareInteractionBlocked = maskQcReview.store !== null;

  const interactiveAi = useWorkbenchInteractiveAi({
    projectId,
    taskId,
    stageKind,
    isVideoTask,
    reviewMode: mode === "review",
    backends,
    currentProject,
    tool: s.tool,
    setTool: s.setTool,
    videoTool: s.videoTool,
    setVideoTool: s.setVideoTool,
    videoFrameIndex,
    selectedId: s.selectedId,
    selectedIds: s.selectedIds,
    visibleAnnotationsData,
    enabledToolUnits,
    isVideoToolEnabled,
    imageMaskSizeDisabledReason,
    imageMaskPersistenceMode,
    routing,
    videoControlsRef,
    rasterMaskWorkerPool,
    rasterResources,
    maskQcAiCandidateRef,
    seedCollecting,
    collectPoint,
    collectBox,
    exemplarOutputMode: s.exemplarOutputMode,
  });
  const { activeAiTool, maskToolActive, sam, samCandidateDisplayGeom } = interactiveAi;

  const { handleFillAttribute, handleEnsureAttributeFields, projectAttributeKeys } =
    useWorkbenchProjectAttributes({
      routeId,
      projectId,
      currentProject,
    });

  const { conflictOpen, setConflictOpen, handleConflictReload, handleConflictOverwrite } =
    useConflictResolution(conflictCbRef, queryClient, taskId);

  const aiRequest = useWorkbenchAiRequest({
    scopeKey:
      projectId && taskId
        ? `${projectId}:${taskId}:${isVideoTask ? `${videoFrameIndex}:${activeVideoSegmentId ?? "whole"}` : "image"}`
        : null,
    onCompleted: async (summary) => {
      await queryClient.invalidateQueries(
        { queryKey: ["predictions", summary.taskId] },
        { throwOnError: true },
      );
    },
  });
  const aiRunning = aiRequest.presentation.status === "running";

  const currentBatchStatus = useMemo<string | undefined>(() => {
    if (!task?.batch_id || !batchList) return undefined;
    return batchList.find((b) => b.id === task.batch_id)?.status;
  }, [task?.batch_id, batchList]);

  const history = useWorkbenchAnnotationHistory({
    taskId,
    meUserId,
    annotationSegmentId,
    annotationQueryKey,
    latestAnnotationQueryKey,
    annotationsRef,
    createAnnotation,
    deleteAnnotationMut,
    updateAnnotationMut,
  });
  const acceptNativeMaskCandidate = useAcceptNativeMaskCandidate({
    taskId,
    videoSegmentId: annotationSegmentId,
    annotationQueryKey,
    meUserId,
    queryClient,
    history,
  });

  const { avgMs } = useSessionStats(
    taskId ?? null,
    projectId ?? null,
    mode === "review" ? "review" : "annotate",
    meUserId ?? null,
  );
  const remainingTaskCount = useMemo(() => {
    if (!tasks.length) return 0;
    return tasks.filter((t) => t.status !== "completed" && t.id !== taskId).length;
  }, [tasks, taskId]);

  const offlineQ = useWorkbenchPrefetchAndOffline({
    mode,
    stageKind,
    projectId,
    taskId,
    meUserId,
    tasks,
    debouncedConf,
    videoCollaborationEnabled,
    imageReadPending: Boolean(imageReadPending),
    history,
  });
  const { online, queueCount, queueReady, syncError, enqueueOnError } = offlineQ;

  const businessLockedForActions =
    projectWriteBlocked ||
    sceneWriteBlocked ||
    (mode === "review"
      ? task?.status !== "review" || videoCollaborationEnabled || !!lockConflict || !!lockError
      : task?.status === "review" ||
        task?.status === "completed" ||
        !!lockConflict ||
        !!lockError ||
        (videoCollaborationEnabled &&
          (!activeVideoSegment ||
            activeVideoSegment.status === "completed" ||
            activeVideoSegment.locked_by !== meUserId ||
            !!videoDomain.segmentLeaseError)));
  const notifyInvalidContinuousBinding = useCallback(
    (error: string) => {
      setTool("select");
      pushToast({ msg: "已退出连续创建", sub: error, kind: "warning" });
    },
    [pushToast, setTool],
  );
  const isLockedForActions = useContinuousCreationGuard({
    intent: s.continuousCreation,
    setIntent: s.setContinuousCreation,
    ownerKey: continuousOwnerKey,
    projectId,
    contextAllowsIntent: stageKind === "image" && mode !== "review",
    businessLocked: businessLockedForActions,
    mediaBlocked: !!contentBlockedReason,
    tool: s.tool,
    bindings: currentProject?.id === projectId ? currentProject?.tool_bindings : undefined,
    onInvalidBinding: notifyInvalidContinuousBinding,
  });
  const pushSliceHistory = history.push;
  const sliceWriteOwner = useRef({ taskId, canWrite: false });
  useLayoutEffect(() => {
    sliceWriteOwner.current = { taskId, canWrite: stageKind === "image" && !isLockedForActions };
  }, [taskId, stageKind, isLockedForActions]);
  const handleCommitPolygonSlice = useCallback(
    async (payload: PolygonSliceCommitRequest) => {
      if (
        !taskId ||
        sliceWriteOwner.current.taskId !== taskId ||
        !sliceWriteOwner.current.canWrite
      ) {
        throw new Error("当前任务不可编辑，请重新打开切割预览");
      }
      const result = await annotationSlicesApi.commitPolygon(taskId, payload);
      pushSliceHistory(
        {
          kind: "slice",
          operationId: result.slice_operation_id,
          resultVersions: result.result_versions,
          restoreExpiresAt: result.restore_expires_at,
        },
        taskId,
      );
      void queryClient.invalidateQueries({ queryKey: ["annotations", taskId] });
    },
    [taskId, pushSliceHistory, queryClient],
  );
  const maskEditorSize = resolveMaskEditorSize(
    isVideoTask,
    stageGeom,
    videoManifest.data?.metadata,
  );
  const maskSessionSelection = s.selectedId ?? "blank";
  const maskSessionAnnotationVersion = useMemo(() => {
    if (!s.selectedId) return undefined;
    return annotationsData?.find((a) => a.id === s.selectedId)?.version;
  }, [annotationsData, s.selectedId]);
  const maskSessionKey = useMemo<MaskSessionKey>(
    () => ({
      taskId,
      frameIndex: isVideoTask ? s.videoFrameIndex : 0,
      toolKey: isVideoTask ? `video:${s.videoTool}` : `image:${s.tool}`,
      routeKey: currentPath,
      selectionKey: maskSessionSelection,
      annotationVersion: maskSessionAnnotationVersion,
    }),
    [
      taskId,
      isVideoTask,
      s.videoFrameIndex,
      s.videoTool,
      s.tool,
      currentPath,
      maskSessionSelection,
      maskSessionAnnotationVersion,
    ],
  );
  const commitCurrentMaskRef = useRef<() => Promise<boolean>>(async () => false);
  const maskPrimaryBusyRef = useRef(false);
  const maskEditor = useMaskEditorSession({
    ...maskEditorSize,
    sessionKey: maskSessionKey,
    suspended: isVideoTask && s.videoPlaybackActive,
    workerPool: rasterMaskWorkerPool,
    resourceCoordinator: rasterResources,
  });
  const maskSessionContextRef = useRef({
    key: maskSessionKey,
    generation: maskEditor.generation,
  });
  maskSessionContextRef.current = {
    key: maskSessionKey,
    generation: maskEditor.generation,
  };
  const hasPendingMaskDraft =
    maskEditor.dirty ||
    maskEditor.operationPreview !== null ||
    maskEditor.instanceOperationPreview !== null;
  const currentVideoSegment = useMemo(
    () =>
      (videoCollaborationEnabled
        ? activeVideoSegment
        : videoSegmentsQuery.data?.segments.find(
            (segment) =>
              segment.start_frame <= s.videoFrameIndex && s.videoFrameIndex <= segment.end_frame,
          )) ?? null,
    [
      activeVideoSegment,
      s.videoFrameIndex,
      videoCollaborationEnabled,
      videoSegmentsQuery.data?.segments,
    ],
  );
  const maskMutations = useMaskMutationWorkflows({
    taskId,
    isVideoTask,
    s,
    currentVideoSegment,
    maskEditor,
    maskSessionContextRef,
    currentTaskIdRef,
    annotationsRef,
    refetchAnnotations,
    annotationQueryKey,
    history,
    pushToast,
    queryClient,
    sliceWriteOwner,
    maskEditorSize,
    transitionInFlightRef: maskInstanceTransitionInFlightRef,
  });
  const nudges = useBboxNudges({
    taskId,
    ownerKey: continuousOwnerKey,
    canWrite: stageKind === "image" && taskLockReady && !isLockedForActions && !sceneWriteBlocked,
    expiresAt: taskLock?.expire_at,
    annotationsRef,
    selectedIds: s.selectedIds,
    stageGeom,
    update: updateAnnotationMut.mutateAsync,
    history,
    warn: (msg) => pushToast({ msg, kind: "warning" }),
  });
  const nudgePending = nudges.preview.size > 0;
  const needsMaskLeaveGuard =
    nudgePending ||
    maskInstanceTransitionInFlightRef.current ||
    maskPrimaryBusyRef.current ||
    (maskEditor.active &&
      (hasPendingMaskDraft || maskEditor.phase === "saving" || maskEditor.phase === "error"));
  maskNavigationGuardRef.current = async () => {
    if (!(await nudges.beforeLeave())) return false;
    if (maskInstanceTransitionInFlightRef.current || maskPrimaryBusyRef.current) {
      pushToast({ msg: "Mask 正在处理", sub: "完成后再离开", kind: "warning" });
      return false;
    }
    if (
      !maskEditor.active ||
      (!hasPendingMaskDraft && maskEditor.phase !== "saving" && maskEditor.phase !== "error")
    ) {
      return true;
    }
    if (maskEditor.phase === "saving") {
      pushToast({ msg: "Mask 正在保存", sub: "保存完成后再离开", kind: "warning" });
      return false;
    }
    const startGeneration = maskEditor.generation;
    const choice = await promptMaskLeaveChoice();
    if (maskSessionContextRef.current.generation !== startGeneration) return false;
    if (choice === "continue") return false;
    if (choice === "save") return commitCurrentMaskRef.current();
    if (maskInstanceTransitionInFlightRef.current || maskPrimaryBusyRef.current) return false;
    maskEditor.cancel();
    return true;
  };
  const requestImageTool = useCallback(
    (nextTool: ToolId) => {
      if (nextTool === s.tool) {
        if (interactiveAi.activePreset) {
          interactiveAi.exitPreset({ silent: true });
        }
        return;
      }
      if (!needsMaskLeaveGuard) {
        if (interactiveAi.activePreset) {
          interactiveAi.exitPreset({ silent: true });
        }
        s.setTool(nextTool);
        return;
      }
      const startGeneration = maskSessionContextRef.current.generation;
      void maskNavigationGuardRef.current().then((allowed) => {
        if (!allowed) return;
        if (maskSessionContextRef.current.generation !== startGeneration) return;
        if (interactiveAi.activePreset) {
          interactiveAi.exitPreset({ silent: true });
        }
        s.setTool(nextTool);
      });
    },
    [interactiveAi, needsMaskLeaveGuard, s],
  );
  const {
    requestTool: requestVideoToolRaw,
    requestScope: requestVideoToolScope,
    requestSelection: requestVideoSelection,
    requestSelectionReady: requestVideoSelectionReady,
    requestFrame: requestVideoReviewFrame,
    requestFrameReady: requestVideoIssueFrame,
    requestLeave: requestVideoLeave,
    requestTemporaryTool: requestTemporaryVideoTool,
    confirmationOpen: videoToolConfirmationOpen,
    settleConfirmation: settleVideoToolConfirmation,
  } = useVideoToolCommands({
    enabled: isVideoTask,
    ownerKey: JSON.stringify([taskId, annotationSegmentId, s.videoFrameIndex, currentPath]),
    state: s,
    controlsRef: videoControlsRef,
    annotationsRef,
    isToolEnabled: isVideoToolEnabled,
    toolDisabledReason: (target) => {
      if (
        target === "keypoint" &&
        !currentProject?.tool_bindings?.keypoint?.keypoint_schema?.nodes?.length
      ) {
        return "请先在项目设置中配置关键点骨骼";
      }
      const prompt =
        target === "smart-point" ||
        target === "smart-box" ||
        target === "magic-box" ||
        target === "exemplar"
          ? promptOfTool(target)
          : null;
      if (!prompt) return undefined;
      if (currentProject?.ai_interactive_enabled === false) return "项目未启用交互式 AI 工具";
      if (routing.isLoading) return "正在协商后端能力，请稍后再选择";
      if (!routing.isPromptSupported(prompt)) return "当前后端不支持此交互模式";
      return undefined;
    },
    needsMaskGuard:
      hasPendingMaskDraft ||
      maskEditor.phase === "saving" ||
      maskMutations.transitionBusy ||
      maskPrimaryBusyRef.current,
    guardMask: () => maskNavigationGuardRef.current(),
    blockedReason: seedCollecting
      ? "请先结束追踪种子采集"
      : maskCompareInteractionBlocked
        ? "请先结束 Mask 证据对比"
        : s.pendingDrawing?.kind === "video_mask"
          ? "请先为 Mask 选择类别或取消保存"
          : maskEditor.phase === "saving" ||
              maskMutations.transitionBusy ||
              maskPrimaryBusyRef.current
            ? "Mask 正在处理，完成后再切换工具"
            : undefined,
    explain: (reason) => pushToast({ msg: reason, kind: "warning" }),
    onUserIntent: videoIssueNavigation.cancel,
  });
  const requestVideoTool = useCallback(
    (nextTool: VideoTool) => {
      void requestVideoToolRaw(nextTool).then((admitted) => {
        if (admitted && interactiveAi.activePreset) {
          interactiveAi.exitPreset({ silent: true });
        }
      });
    },
    [interactiveAi, requestVideoToolRaw],
  );
  const requestInteractivePreset = useCallback(
    (backendId: string, modeId: string) => {
      const validation = interactiveAi.validatePreset(backendId, modeId);
      if (!validation.ok) {
        interactiveAi.selectPreset(backendId, modeId);
        return;
      }
      const targetTool = validation.preset.toolId;
      if (isVideoTask) {
        if (
          s.videoTool === targetTool &&
          !needsMaskLeaveGuard &&
          !s.pendingDrawing &&
          !seedCollecting &&
          !maskCompareInteractionBlocked
        ) {
          interactiveAi.selectPreset(backendId, modeId);
          return;
        }
        void requestVideoToolRaw(targetTool as VideoTool).then((admitted) => {
          if (!admitted) return;
          interactiveAi.selectPreset(backendId, modeId);
        });
        return;
      }
      if (!needsMaskLeaveGuard) {
        interactiveAi.selectPreset(backendId, modeId);
        return;
      }
      const startGeneration = maskSessionContextRef.current.generation;
      void maskNavigationGuardRef.current().then((allowed) => {
        if (!allowed) return;
        if (maskSessionContextRef.current.generation !== startGeneration) return;
        interactiveAi.selectPreset(backendId, modeId);
      });
    },
    [
      interactiveAi,
      isVideoTask,
      maskCompareInteractionBlocked,
      needsMaskLeaveGuard,
      requestVideoToolRaw,
      s.pendingDrawing,
      s.videoTool,
      seedCollecting,
    ],
  );
  requestVideoSeedToolRef.current = requestTemporaryVideoTool;
  requestIssueFrameRef.current = requestVideoIssueFrame;
  videoLeaveGuardRef.current = isVideoTask ? requestVideoLeave : async () => true;
  useEffect(() => {
    const isDirty = () =>
      maskMutations.transitionBusy || (maskEditor.active && hasPendingMaskDraft);
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!isDirty()) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    const unregisterDesktop = registerDesktopUnsavedGuard(isDirty);
    return () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
      unregisterDesktop();
    };
  }, [hasPendingMaskDraft, maskEditor.active, maskMutations.transitionBusy]);

  const imageActions = useImageAnnotationActions({
    taskId,
    maskRouteKey: currentPath,
    maskSessionKey,
    videoSegmentId: annotationSegmentId,
    projectId,
    meUserId,
    queryClient,
    history,
    s,
    pushToast,
    recordRecentClass,
    annotationsData,
    annotationsRef,
    predictionsData,
    userBoxes,
    stageGeom,
    iouDedupThreshold: currentProject?.iou_dedup_threshold ?? 0.7,
    classes,
    toolBindings: currentProject?.tool_bindings,
    activeToolHasOwnClasses: toolView.hasOwnClasses,
    keypointNodeCount: toolView.keypointSchema?.nodes.length ?? 0,
    sam,
    samMaskRecords: interactiveAi.samMaskCandidates.records,
    acceptNativeMask: acceptNativeMaskCandidate,
    createAnnotationAsync: (payload) => createAnnotation.mutateAsync(payload),
    updateAnnotationAsync: (annotationId, payload, etag) =>
      updateAnnotationMut.mutateAsync({ annotationId, payload, etag }, { queueOffline: false }),
    isLocked: isLockedForActions,
    enqueueOnError,
    maskEditor,
    maskPersistenceMode: imageMaskPersistenceMode,
    mutations: {
      create: createAnnotation,
      update: { mutate: (vars, opts) => updateAnnotationMut.mutate(vars, opts) },
      delete: { mutate: (id, opts) => deleteAnnotationMut.mutate(id, opts) },
    },
    markPendingGeom,
    sceneMode: stageKind === "image" && Boolean(activeSceneId),
    sceneTemporalScope: s.imageSceneTemporalScope,
    activeStickyTrack: stageKind === "image" ? activeStickySceneTrack : null,
  });
  const {
    aiBoxes,
    batchEligibleCount,
    clipboard,
    batchChanging,
    setBatchChanging,
    samPendingGeom,
    handlePickMaskPendingClass,
    handleCancelMaskPendingClass,
    optimisticEnqueueCreate,
    handlePickPendingClass,
    submitPolygon,
    submitPolyline,
    handleDeleteBox: handleDeleteBoxNow,
    handlePatchShapeFlag,
    polygonDraftPoints,
    setPolygonDraftPoints,
    polygonHandle,
    handleBatchDelete: handleBatchDeleteNow,
    handleBatchPatchFlag,
    handleJoinSelectedPolygons,
    handleStartBatchChangeClass,
    handleRejectPrediction,
    handleAcceptPrediction,
    handleRefinePrediction,
    commitMaskAsPolygon,
    cancelMaskEdit,
    handleStartChangeClass,
  } = imageActions;

  const selectionAndContinuous = useWorkbenchSelectionAndContinuous({
    mode,
    stageKind,
    isVideoTask,
    projectId,
    currentProject,
    task,
    toolUnitId: toolView.toolUnitId,
    isLockedForActions,
    s,
    hasManualDraft: imageActions.hasManualDraft,
    clipboard,
    annotationsRef,
    handleDeleteBoxNow,
    handleBatchDeleteNow,
    seedCollecting,
    requestVideoSelection,
    needsMaskLeaveGuard,
    maskSessionContextRef,
    maskNavigationGuardRef,
  });
  const { handleDeleteBox, handleBatchDelete, handleSelectBox, enterImageRasterMaskEdit } =
    selectionAndContinuous;

  const aiExecution = useWorkbenchAiExecution({
    projectId: secondaryProjectId,
    taskId,
    taskDisplayId: task?.display_id,
    isVideoTask,
    videoFrameIndex,
    videoControlsRef,
    batchBackendId,
    aiModel,
    backends,
    capIndex: routing.capIndex,
    aiUnavailableReason,
    notifyAiUnavailable,
    aiRequest,
    projectPipeline,
    availableBackendIds,
    pipelineMissingBackends,
  });

  const videoActions = useVideoAnnotationActions({
    taskId,
    meUserId,
    projectId,
    videoSegmentId: annotationSegmentId,
    annotationQueryKey,
    queryClient,
    history,
    s,
    annotationsRef,
    pushToast,
    recordRecentClass,
    optimisticEnqueueCreate,
    enqueueOnError,
    activeToolHasOwnClasses: toolView.hasOwnClasses,
    mutations: {
      create: createAnnotation,
      update: { mutate: (vars, opts) => updateAnnotationMut.mutate(vars, opts) },
      delete: { mutate: (id, opts) => deleteAnnotationMut.mutate(id, opts) },
    },
  });

  const maskDomain = useWorkbenchMaskAndVideoSam({
    mode,
    taskId,
    currentPath,
    isVideoTask,
    isLockedForActions,
    lockConflict,
    lockError,
    maskCompareInteractionBlocked,
    s,
    classes,
    visibleAnnotationsData,
    annotationsRef,
    annotationQueryKey,
    maskCapabilities,
    imageMaskPersistenceMode,
    maskEditor,
    maskSessionContextRef,
    maskInstanceTransitionInFlightRef,
    maskInstanceTransitionBusy: maskMutations.transitionBusy,
    maskInstanceCommitting: maskMutations.committing,
    maskInstanceRefreshing: maskMutations.refreshing,
    maskInstanceCommitError: maskMutations.commitError,
    maskInstanceRecovery: maskMutations.recovery,
    maskInstanceCommitBlocked: maskMutations.commitBlocked,
    runMaskInstanceOperation: maskMutations.runMaskInstanceOperation,
    requestCommitMaskInstanceOperation: maskMutations.requestCommitMaskInstanceOperation,
    refreshMaskInstanceOperation: maskMutations.refreshMaskInstanceOperation,
    maskPrimaryBusyRef,
    commitCurrentMaskRef,
    maskNavigationGuardRef,
    commitMaskAsPolygon,
    cancelMaskEdit,
    handleCancelMaskPendingClass,
    handlePickMaskPendingClass,
    handleCancelVideoMaskPendingClass: videoActions.handleCancelVideoMaskPendingClass,
    handlePickVideoPendingClass: videoActions.handlePickVideoPendingClass,
    handlePickPendingClass,
    handleVideoMaskCommit: videoActions.handleVideoMaskCommit,
    handleVideoCreateWithClass: videoActions.handleVideoCreateWithClass,
    handleVideoPointsCreateWithClass: videoActions.handleVideoPointsCreateWithClass,
    imageActions,
    currentVideoSegment,
    videoFrameCount,
    videoSegments: videoSegmentsQuery.data?.segments,
    trackerJobs,
    videoControlsRef,
    sam,
    samCandidateDisplayGeom,
    acceptNativeMaskCandidate,
  });
  const {
    imageMaskInteractionBlocked,
    openAnnotationConversion,
    maskPrimary,
    stageMaskEditor,
    videoSamPendingAccept,
    handleCancelPending,
  } = maskDomain;

  const selectedAnnotationForPanel = useMemo<AnnotationResponse | null>(() => {
    if (!s.selectedId || s.selectedIds.length > 1) return null;
    return allVisibleTaskAnnotations.find((a) => a.id === s.selectedId) ?? null;
  }, [allVisibleTaskAnnotations, s.selectedId, s.selectedIds.length]);

  const videoCommentAnchor = useMemo<AnnotationCommentAnchor | null>(() => {
    const ann = selectedAnnotationForPanel;
    if (!isVideoTask || !ann) return null;
    if (isVideoTrack(ann)) {
      const resolved = resolveTrackAtFrame(ann.geometry, s.videoFrameIndex);
      return {
        kind: "video_frame",
        frameIndex: s.videoFrameIndex,
        trackId: ann.geometry.track_id,
        source: resolved?.source ?? null,
      };
    }
    if (isVideoBbox(ann)) {
      return {
        kind: "video_frame",
        frameIndex: ann.geometry.frame_index,
        source: "legacy",
      };
    }
    return null;
  }, [isVideoTask, s.videoFrameIndex, selectedAnnotationForPanel]);

  const { handleUpdateAttributes, focusRequiredAttribute, getAnnotationAttributeSchema } =
    useWorkbenchAnnotationAttributes({
      taskId,
      meUserId,
      currentProject,
      toolAttributeSchema: toolView.attributeSchema,
      isLockedForActions,
      scenePlaybackRef,
      setScenePlayback,
      annotationsRef,
      currentTaskIdRef,
      updateAnnotationMut,
      history,
      setSelectedId,
    });
  const hoveredCommentShapes = useHoveredCommentStore(selectEffectiveShapes);
  const submitBlockedReason = useMemo(() => {
    if (contentBlockedReason) return contentBlockedReason;
    if (nudgePending)
      return nudges.failed ? "微调未保存，请先处理后再提交" : "正在保存微调，请稍候";
    if (!queueReady) return "正在检查本机待同步记录，请稍候";
    return resolveSubmitBlockedReason({
      pendingWrites: pendingAnnotationWrites,
      maskSaving:
        maskMutations.transitionBusy || maskPrimary.pending || maskEditor.phase === "saving",
      maskDraft: hasPendingMaskDraft,
      localDraft: imageActions.hasManualDraft,
      queueCount,
      syncError,
    });
  }, [
    nudgePending,
    nudges.failed,
    contentBlockedReason,
    hasPendingMaskDraft,
    imageActions.hasManualDraft,
    maskEditor.phase,
    maskMutations.transitionBusy,
    maskPrimary.pending,
    pendingAnnotationWrites,
    queueCount,
    queueReady,
    syncError,
  ]);
  const submitBlockedReasonRef = useRef<string | null>(null);
  submitBlockedReasonRef.current = submitBlockedReason;
  const pendingSaveStateRef = useRef({
    taskId,
    pendingAnnotationWrites,
    nudgePending,
    nudgeFailed: nudges.failed,
    hasPendingMaskDraft,
    hasManualDraft: imageActions.hasManualDraft,
    maskSaving:
      maskMutations.transitionBusy || maskPrimary.pending || maskEditor.phase === "saving",
    queueCount,
    queueReady,
    syncError,
  });
  pendingSaveStateRef.current = {
    taskId,
    pendingAnnotationWrites,
    nudgePending,
    nudgeFailed: nudges.failed,
    hasPendingMaskDraft,
    hasManualDraft: imageActions.hasManualDraft,
    maskSaving:
      maskMutations.transitionBusy || maskPrimary.pending || maskEditor.phase === "saving",
    queueCount,
    queueReady,
    syncError,
  };

  useEffect(() => {
    const hasUnsavedWork = () => {
      const state = pendingSaveStateRef.current;
      return (
        state.pendingAnnotationWrites > 0 ||
        state.nudgePending ||
        state.nudgeFailed ||
        state.hasManualDraft ||
        state.queueCount > 0 ||
        Boolean(state.syncError)
      );
    };
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!hasUnsavedWork()) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    const unregisterDesktop = registerDesktopUnsavedGuard(hasUnsavedWork);
    return () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
      unregisterDesktop();
    };
  }, []);

  const waitForPendingSaves = useCallback(async (): Promise<{ ok: boolean; error?: string }> => {
    const targetTaskId = pendingSaveStateRef.current.taskId;
    if (!targetTaskId) return { ok: false, error: "当前任务不可用" };

    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const snap = pendingSaveStateRef.current;
      if (snap.taskId !== targetTaskId) return { ok: false, error: "当前任务已切换" };
      if (snap.nudgeFailed) return { ok: false, error: "微调保存失败，草稿已保留，请重试" };
      if (snap.syncError) return { ok: false, error: snap.syncError };
      const pendingMutations = queryClient
        .getMutationCache()
        .findAll({ mutationKey: ["annotation-write", targetTaskId], status: "pending" });
      const stillSaving =
        pendingMutations.length > 0 ||
        snap.pendingAnnotationWrites > 0 ||
        snap.nudgePending ||
        snap.maskSaving ||
        !snap.queueReady;
      if (!stillSaving) break;
      await new Promise((resolve) => window.setTimeout(resolve, 50));
    }

    const finalSnap = pendingSaveStateRef.current;
    if (finalSnap.taskId !== targetTaskId) return { ok: false, error: "当前任务已切换" };
    if (finalSnap.nudgeFailed) return { ok: false, error: "微调保存失败，草稿已保留，请重试" };
    if (finalSnap.syncError) return { ok: false, error: finalSnap.syncError };
    const erroredWrite = queryClient
      .getMutationCache()
      .findAll({ mutationKey: ["annotation-write", targetTaskId] })
      .some((m) => m.state.status === "error" && m.state.submittedAt > Date.now() - 15_000);
    if (erroredWrite) {
      return { ok: false, error: "标注写入失败，草稿已保留，请重试后再完成" };
    }
    if (
      finalSnap.pendingAnnotationWrites > 0 ||
      finalSnap.nudgePending ||
      finalSnap.maskSaving ||
      !finalSnap.queueReady
    ) {
      return { ok: false, error: "等待保存超时，草稿已保留，请稍后重试" };
    }
    if (finalSnap.hasPendingMaskDraft || finalSnap.hasManualDraft) {
      return { ok: false, error: "当前仍有未保存草稿，请先保存后再完成" };
    }
    if (finalSnap.queueCount > 0) {
      return { ok: false, error: "离线队列仍有未同步操作，请等待同步完成后重试" };
    }
    return { ok: true };
  }, [queryClient]);

  const isCurrentSubmitContext = useCallback(
    () =>
      Boolean(meUserId) &&
      useAuthStore.getState().user?.id === meUserId &&
      currentTaskIdRef.current === taskId,
    [meUserId, taskId],
  );

  const {
    navigateTask,
    smartNext,
    handleSubmitTask: submitTask,
  } = useWorkbenchTaskFlow({
    taskId,
    task,
    tasks,
    hasNextPage,
    isFetchingNextPage,
    fetchNextPage,
    annotationsRef,
    annotationsData,
    currentProject,
    attributeSchema: toolView.attributeSchema,
    getAttributeSchema: getAnnotationAttributeSchema,
    userBoxesCount: userBoxes.length,
    isPersonal,
    submitBlockedReason,
    submitBlockedReasonRef,
    waitForPendingSaves,
    isCurrentContext: isCurrentSubmitContext,
    currentUserId: meUserId,
    setCurrentTaskId: selectTask,
    setSelectedId: s.setSelectedId,
    focusRequiredAttribute,
    pushToast,
    submitTaskMut,
  });
  const handleSubmitTask = useCallback(() => {
    if (scenePlaybackRef.current || sceneWriteBlocked) return;
    submitTask();
  }, [sceneWriteBlocked, submitTask]);

  const annotateModeState = useAnnotateMode({
    mode,
    isPersonal,
    taskId: scenePlaybackActive ? undefined : taskId,
    task,
    navigateTask,
    smartNext,
    onSubmit: handleSubmitTask,
    isSubmitting: submitTaskMut.isPending,
    pushToast,
    isCurrentContext: isCurrentSubmitContext,
  });
  const reviewModeState = useReviewMode({
    mode,
    taskId: scenePlaybackActive ? undefined : taskId,
    task,
    claim: reviewClaim,
    navigateTask,
    pushToast,
    isCurrentContext: isCurrentSubmitContext,
    releaseTaskLock,
    resumeTaskLock,
  });
  const modeState = mode === "review" ? reviewModeState : annotateModeState;
  const imageRasterMaskDescriptors = useMemo(() => {
    if (isVideoTask || !taskId || maskCapabilities.data?.read_enabled !== true) return [];
    return [
      ...buildImageRasterMaskDescriptors(visibleAnnotationsData, rasterMaskSelectedIds),
      ...buildImagePredictionMaskDescriptors(
        taskId,
        modeState.diffMode === "final" ? [] : aiBoxes,
        rasterMaskSelectedIds,
      ),
    ];
  }, [
    aiBoxes,
    isVideoTask,
    maskCapabilities.data?.read_enabled,
    modeState.diffMode,
    rasterMaskSelectedIds,
    taskId,
    visibleAnnotationsData,
  ]);
  const imageRasterMasks = useRasterMaskRecords({
    scopeKey:
      !isVideoTask && maskCapabilities.data?.read_enabled === true ? (taskId ?? null) : null,
    descriptors: imageRasterMaskDescriptors,
    workerPool: rasterMaskWorkerPool,
    resourceCoordinator: rasterResources,
    resourceOwner: "mask-render:image",
  });
  const imageAnnotationMaskRecords = useMemo(
    () =>
      imageRasterMasks.records.filter(
        (record): record is typeof record & { source: "annotation" } =>
          record.source === "annotation",
      ),
    [imageRasterMasks.records],
  );
  const imagePredictionMaskRecords = useMemo(
    () =>
      imageRasterMasks.records.filter(
        (record): record is typeof record & { source: "prediction" } =>
          record.source === "prediction",
      ),
    [imageRasterMasks.records],
  );
  const { topbarActions } = modeState;
  const isLocked = modeState.isLocked || sceneWriteBlocked || !!contentBlockedReason;
  const canEditChapters = !isLocked && isOwner;
  const classPickable =
    (stageKind === "3d" && !isLocked) ||
    (Boolean(selectionAndContinuous.continuousCreation) &&
      selectionAndContinuous.continuousCreationAllowed);
  const handleBeforeOpenClassCreation = useCallback(() => {
    videoControlsRef.current?.pausePlayback({ snapToGrid: false });
  }, [videoControlsRef]);
  const refetchProjectForClassCreation = useCallback(() => projectQuery.refetch(), [projectQuery]);
  const classCreation = useWorkbenchClassCreation({
    routeId,
    projectId,
    currentProject,
    isOwner,
    stageKind,
    multimodalSurface: stageKind === "3d" ? multimodalSurface : undefined,
    tool: s.tool,
    videoTool: s.videoTool,
    threeDTool: s.threeDTool,
    activeClass: s.activeClass,
    classPickable,
    continuousCreation: selectionAndContinuous.continuousCreation,
    hasManualDraft: imageActions.hasManualDraft,
    setActiveClass: s.setActiveClass,
    setContinuousCreation: s.setContinuousCreation,
    refetchProject: refetchProjectForClassCreation,
    onBeforeOpen: handleBeforeOpenClassCreation,
  });
  const videoTimelineChapterControls = useMemo<VideoTimelineChapterControls | undefined>(() => {
    if (!isVideoTask) return undefined;
    const rangeSelectPurpose = resolveVideoTimelineRangePurpose(
      chapterDraftArmed,
      Boolean(propagateDialog),
    );
    return {
      rangeSelectPurpose,
      onRangeSelect: handleTimelineRangeSelect,
      onResizeChapter: canEditChapters ? handleResizeChapter : undefined,
      hoveredChapterId: videoDomain.hoveredChapterId,
      onHoverChapter: videoDomain.setHoveredChapterId,
    };
  }, [
    isVideoTask,
    propagateDialog,
    chapterDraftArmed,
    handleTimelineRangeSelect,
    canEditChapters,
    handleResizeChapter,
    videoDomain.hoveredChapterId,
    videoDomain.setHoveredChapterId,
  ]);
  const isSubmittingTask = topbarActions.isSubmitting ?? submitTaskMut.isPending;
  const saveState =
    syncError || nudges.failed
      ? ("sync-error" as const)
      : nudgePending ||
          !queueReady ||
          pendingAnnotationWrites > 0 ||
          maskMutations.transitionBusy ||
          maskPrimary.pending ||
          maskEditor.phase === "saving" ||
          hasPendingMaskDraft ||
          imageActions.hasManualDraft
        ? ("saving" as const)
        : queueCount > 0
          ? ("local" as const)
          : ("saved" as const);

  const workspaceUi = useWorkbenchWorkspaceUi({
    mode,
    isVideoTask,
    isLocked,
    lockConflict,
    lockError,
    currentProject,
    s,
    diffMode: modeState.diffMode,
    aiBoxes,
    visibleAnnotationsData,
    selectedAnnotationForPanel,
    editingClassUnit,
    toolAttributeSchema: toolView.attributeSchema,
    handleUpdateTrackAttributes: videoActions.handleUpdateTrackAttributes,
    handleUpdateAttributes,
    trackerUnavailableReason,
    propagateDialog,
    openPropagateDialog,
    workspaceCommands,
    rightOverlayInset: threeDSelectionCard?.rightOverlayInset,
  });

  const multimodalCameraRolesRef = useRef<string[]>([]);
  const multimodalBridgeRef = useRef<MultimodalWorkbenchBridge | null>(null);
  multimodalBridgeRef.current = multimodalBridge;
  const handleMultimodalCameraRolesChange = useCallback((roles: string[]) => {
    multimodalCameraRolesRef.current = roles;
  }, []);
  const allTaskAnnotationsRef = useRef<AnnotationResponse[]>([]);
  allTaskAnnotationsRef.current = allTaskAnnotations ?? [];
  const clearSelectionIfIncompatibleForView = useCallback(
    (nextView: typeof s.canvasView) => {
      if (s.selectedIds.length === 0) return;
      const all = allTaskAnnotationsRef.current;
      if (nextView.mode === "3d") {
        if (s.selectedIds.some((id) => all.some((a) => a.id === id && Boolean(a.sensor_role)))) {
          s.setSelectedId(null);
        }
        return;
      }
      if (nextView.mode === "camera-2d") {
        if (
          s.selectedIds.some(
            (id) => !all.some((a) => a.id === id && a.sensor_role === nextView.role),
          )
        ) {
          s.setSelectedId(null);
        }
        return;
      }
      if (
        s.selectedIds.some((id) =>
          all.some((a) => a.id === id && Boolean(a.sensor_role) && a.sensor_role !== nextView.role),
        )
      ) {
        s.setSelectedId(null);
      }
    },
    [s],
  );
  const handleMultimodalView3D = useCallback(() => {
    if (multimodalCameraRolesRef.current.length === 0) return;
    if (multimodalBridgeRef.current) {
      multimodalBridgeRef.current.activateThreeD();
      return;
    }
    const nextView = { mode: "3d" as const };
    clearSelectionIfIncompatibleForView(nextView);
    s.setCanvasView(nextView);
  }, [clearSelectionIfIncompatibleForView, s]);
  const handleMultimodalCycleCamera = useCallback(
    (dir: -1 | 1) => {
      const roles = multimodalCameraRolesRef.current;
      if (roles.length === 0) return;
      if (multimodalBridgeRef.current) {
        multimodalBridgeRef.current.cycleCamera(dir);
        return;
      }
      const currentRole = getMultimodalCameraRole(s.canvasView);
      const idx = currentRole ? roles.indexOf(currentRole) : -1;
      const nextRole =
        idx < 0
          ? dir === 1
            ? roles[0]
            : roles[roles.length - 1]
          : roles[(idx + dir + roles.length) % roles.length];
      const nextView = selectCameraTabInView(s.canvasView, nextRole);
      clearSelectionIfIncompatibleForView(nextView);
      s.setCanvasView(nextView);
    },
    [clearSelectionIfIncompatibleForView, s],
  );
  const handleMultimodalToggleSplit = useCallback(() => {
    const roles = multimodalCameraRolesRef.current;
    if (roles.length === 0) return;
    if (multimodalBridgeRef.current) {
      multimodalBridgeRef.current.toggleSplit();
      return;
    }
    const remembered = s.getLastCameraRole();
    const fallbackRole = remembered && roles.includes(remembered) ? remembered : (roles[0] ?? null);
    const canSplit = canEnableSplitView(typeof window !== "undefined" ? window.innerWidth : 1440);
    const nextView = toggleSplitView(s.canvasView, fallbackRole, s.getLastSplitRatio(), canSplit);
    if (nextView === s.canvasView) return;
    clearSelectionIfIncompatibleForView(nextView);
    s.setCanvasView(nextView);
  }, [clearSelectionIfIncompatibleForView, s]);
  const handleMultimodalSwitchSplitSurface = useCallback(() => {
    if (multimodalBridgeRef.current) {
      multimodalBridgeRef.current.cycleActiveGroup();
      return;
    }
    s.setCanvasView((current) => switchSplitActiveSurface(current));
  }, [s]);
  const handleOpenProjectToolSettings = useCallback(() => {
    if (projectId) navigate(`/projects/${projectId}/settings/classes`);
  }, [navigate, projectId]);

  const presetHotkeys = useMemo(
    () =>
      resolveInteractivePresetHotkeys(
        interactiveAi.eligiblePresets,
        stageKind === "3d" ? "threed" : stageKind,
        workspaceUi.shortcutPrefs.effective,
        workspaceUi.shortcutPrefs.matchMode,
      ),
    [
      interactiveAi.eligiblePresets,
      stageKind,
      workspaceUi.shortcutPrefs.effective,
      workspaceUi.shortcutPrefs.matchMode,
    ],
  );
  const presetHotkeyLabels = useMemo<Record<string, string>>(() => {
    const map: Record<string, string> = {};
    for (const entry of presetHotkeys) {
      map[entry.key] = entry.label;
    }
    return map;
  }, [presetHotkeys]);

  const { spacePan, markSpacePanDrag } = useWorkbenchHotkeys({
    s,
    history: nudges.history,
    classes,
    currentProject,
    annotationsRef,
    batchChanging,
    setBatchChanging,
    cancelPendingDrawing: () => handleCancelPending("escape"),
    cancelManualDrawing: imageActions.cancelManualDrawing,
    showHotkeys,
    navigateTask,
    smartNext,
    setFitTick,
    onCrossFramePropagate: crossFramePropagate,
    onCrossFramePropagateBatch: crossFramePropagateBatch,
    onOpenSceneTrackOps: () =>
      openTrackWorkbench({
        view: "track",
        trackOperation: "mark_absent",
      }),
    recordRecentClass,
    handleDeleteBox,
    handleBatchDelete,
    handlePatchShapeFlag,
    handleStartChangeClass,
    handleStartBatchChangeClass,
    handleSubmitTask,
    handleAcceptPrediction,
    handleRejectPrediction,
    handleUpdateAttributes,
    handleVideoSetSelectedClass: videoActions.handleVideoSetSelectedClass,
    aiBoxes,
    setShowHotkeys,
    clipboard,
    pushToast,
    nudges,
    polygonDraftPoints,
    polygonDraft: s.tool === "polygon" ? polygonHandle : undefined,
    setPolygonDraftPoints,
    submitPolygon,
    submitPolyline,
    taskId,
    disabled: workbenchSettingsOpen || showHotkeys,
    classPickerActive: !!samPendingGeom || !!videoSamPendingAccept,
    stage: stageKind === "3d" ? "threed" : stageKind,
    multimodalSurface: stageKind === "3d" ? multimodalSurface : undefined,
    onMultimodalView3D: stageKind === "3d" ? handleMultimodalView3D : undefined,
    onMultimodalCycleCamera: stageKind === "3d" ? handleMultimodalCycleCamera : undefined,
    onMultimodalToggleSplit: stageKind === "3d" ? handleMultimodalToggleSplit : undefined,
    onMultimodalSwitchSplitSurface:
      stageKind === "3d" ? handleMultimodalSwitchSplitSurface : undefined,
    videoMode: isVideoTask,
    sceneMode: stageKind === "image" && Boolean(sceneHeaderContext),
    isPersonal,
    hasSelectedSceneTrack:
      stageKind === "image" &&
      Boolean(sceneHeaderContext) &&
      Boolean(
        s.selectedId &&
        visibleAnnotationsData.some((ann) => ann.id === s.selectedId && Boolean(ann.track_id)),
      ),
    onToggleScenePlayback: handleToggleImageScenePlayback,
    requestVideoTool,
    samplingActive,
    videoControlsRef,
    shortcutMode: workspaceUi.shortcutPrefs.matchMode,
    shortcutsEffective: workspaceUi.shortcutPrefs.effective,
    presetHotkeys,
    onSelectPreset: requestInteractivePreset,
    isPromptSupported: routing.isPromptSupported,
    aiInteractiveEnabled: currentProject?.ai_interactive_enabled,
    maskToolDisabledReason: imageMaskSizeDisabledReason,
    maskEditor: stageMaskEditor,
    onMaskPrimaryAction: () => void maskPrimary.runPrimary(),
    onMaskSecondaryAction: () => void maskPrimary.runSecondary(),
    maskTaskReadOnly:
      isLockedForActions ||
      imageMaskInteractionBlocked ||
      maskMutations.transitionBusy ||
      maskCompareInteractionBlocked,
    maskPixelReadOnly: maskEditor.tiledReadOnly,
    maskInteractionFrozen: maskCompareInteractionBlocked,
  });

  const sceneTrackNumbers = useMemo(() => {
    const nextSceneId = sceneTimelineSnapshot?.sceneId ?? null;
    if (sceneTrackRegistryRef.current.sceneId !== nextSceneId) {
      sceneTrackRegistryRef.current = { sceneId: nextSceneId, map: new Map() };
    }
    return syncStableSceneTrackNumbers(
      sceneTrackRegistryRef.current.map,
      sceneTimelineSnapshot?.tracks,
      allVisibleTaskAnnotations.map((ann) => ann.track_id ?? "").filter(Boolean),
    );
  }, [allVisibleTaskAnnotations, sceneTimelineSnapshot?.sceneId, sceneTimelineSnapshot?.tracks]);

  const selectionCardEligible =
    stageKind === "image" || stageKind === "video" || stageKind === "3d";
  const canConfigureSecondaryInference = mode === "annotate" && hasPermission("task.annotate");
  const canUseSecondaryInference = stageKind === "image" && canConfigureSecondaryInference;
  const selectedIds = s.selectedIds;
  const selectionCount = selectedIds.length;
  const trackerDialogOpen = Boolean(propagateDialog);
  const handleOpenSceneTrackWorkbenchFromCard = useCallback(
    (targetTrackId: string) => {
      if (threeDTrackActionsBridge?.openTrackOps) {
        threeDTrackActionsBridge.openTrackOps(targetTrackId);
        return;
      }
      openTrackWorkbench({ view: "track", trackOperation: "mark_absent" });
    },
    [openTrackWorkbench, threeDTrackActionsBridge],
  );
  const { renderVideoTrackSidebar, selectionCard } = useWorkbenchSelectionCard({
    mode,
    selectedId: s.selectedId,
    meUserId,
    reviewDisplayMode: modeState.diffMode,
    trackSectionCollapsed: s.trackSectionCollapsed,
    setTrackSectionCollapsed: s.setTrackSectionCollapsed,
    requestVideoSelection,
    handleVideoUpdate: videoActions.handleVideoUpdate,
    handleVideoConvertToBboxes: videoActions.handleVideoConvertToBboxes,
    setVideoBatchTracks,
    trackerJobsByAnnotation: trackerJobs.byAnnotation,
    onCancelTrackerJob: trackerJobs.cancel,
    trackColorOverrides: s.trackColorOverrides,
    setVideoTrackColor: s.setVideoTrackColor,
    handleUpdateTrackAttributes: videoActions.handleUpdateTrackAttributes,
    handleUpdateKeyframeAttributes: videoActions.handleUpdateKeyframeAttributes,
    handlePropagateKeyframe: videoActions.handlePropagateKeyframe,
    onOpenTrackWorkbench: () => openTrackWorkbench(),
    samplingStep,
    propagateOverwrite: currentProject?.rendering_config?.propagateOverwrite ?? null,
    selectionCardEligible,
    selectionCount,
    selectedAiBox: workspaceUi.selectedAiBox,
    selectedAnnotationForPanel,
    stageKind,
    isLocked,
    selectedIds,
    imageWidth,
    imageHeight,
    videoFps,
    videoFrameIndex,
    setVideoFrameIndex,
    attributeSchema: toolView.attributeSchema,
    imageMaskPersistenceMode,
    userBoxes,
    visibleAnnotations: visibleAnnotationsData,
    videoBatchTracks,
    annotationsSnapshotRef: annotationsRef,
    classes,
    hiddenVideoTrackIds: s.hiddenVideoTrackIds,
    lockedVideoTrackIds: s.lockedVideoTrackIds,
    rasterMaskStatusById: imageRasterMasks.statusById,
    rasterMaskRetry: imageRasterMasks.retry,
    videoMaskKeyframeActions: maskMutations.videoMaskKeyframeActions,
    threeDSelectionCard,
    sceneTrackNumbers,
    onOpenSceneTrackWorkbench:
      !isVideoTask && sceneTimelineSnapshot ? handleOpenSceneTrackWorkbenchFromCard : undefined,
    setSelectedId,
    handleSelectBox,
    requestVideoTool,
    onStartBatchChangeClass: handleStartBatchChangeClass,
    onJoinSelectedPolygons: handleJoinSelectedPolygons,
    onBatchPatchFlag: handleBatchPatchFlag,
    onBatchDelete: handleBatchDelete,
    onVideoBatchDelete: videoActions.handleVideoBatchDelete,
    onComposeTracks: videoActions.handleVideoComposeTracks,
    onVideoBatchRename: videoActions.handleVideoBatchRename,
    onStartChangeClass: handleStartChangeClass,
    onDeleteBox: handleDeleteBox,
    onUpdateAttributes: handleUpdateAttributes,
    onPatchShapeFlag: handlePatchShapeFlag,
    acceptPrediction: handleAcceptPrediction,
    rejectPrediction: handleRejectPrediction,
    refinePrediction: handleRefinePrediction,
    openAnnotationConversion,
    enterImageRasterMaskEdit,
    toggleHiddenVideoTrack: s.toggleHiddenVideoTrack,
    toggleLockedVideoTrack: s.toggleLockedVideoTrack,
    openPropagateDialog,
    floatingSelectionPosition: workspaceUi.floatingSelectionPosition,
    onSelectionPositionChange: workspaceUi.onSelectionPositionChange,
    floatingSelectionCollapsed: workspaceUi.floatingSelection.collapsed,
    trackerDialogOpen,
    videoTrackerContentVisible: workspaceUi.workspaceState.videoTrackerContentVisible,
    tool,
    collapseSelectionCard: workspaceUi.collapseSelectionCard,
    expandSelectionCard: workspaceUi.expandSelectionCard,
    secondaryBarHidden,
    canUseSecondaryInference,
    setSecondaryBarHidden,
  });

  const secondaryEligible =
    canUseSecondaryInference &&
    !secondaryBarHidden &&
    !maskToolActive &&
    !isAIToolId(activeAiTool) &&
    !!selectedAnnotationForPanel &&
    !isLocked;
  const { capabilities: secondaryCapabilities } = useSecondaryCapabilities(
    secondaryEligible ? projectId : undefined,
  );

  const canOpenDirectTask =
    directTask && task === directTask && (!currentTaskId || currentTaskId === directTask.id);
  const waitingForTaskList = isTaskListLoading && !canOpenDirectTask && !hasRetainedTask;
  const discussionAndPet = useWorkbenchDiscussionAndPet({
    mode,
    stageKind,
    isVideoTask,
    projectId,
    taskId,
    meUserId,
    locationKey: location.key,
    locationPathname: location.pathname,
    locationSearch: location.search,
    discussionRequest,
    discussionTaskError,
    isProjectLoading,
    waitingForTaskList,
    shouldLoadDirectTask,
    directTaskLoading: directTaskQuery.isLoading,
    refetchDirectTask: () => directTaskQuery.refetch(),
    annotationsData,
    annotationsReady,
    annotationsRef,
    refetchAnnotations,
    visibleAnnotationsData,
    selectedId: s.selectedId,
    selectedIds,
    selectedAiBox: workspaceUi.selectedAiBox,
    selectionCount,
    selectionCard,
    selectionSourceKind: workspaceUi.selectionSourceKind,
    attributeSchema: toolView.attributeSchema,
    diffMode: modeState.diffMode,
    aiBoxesLength: aiBoxes.length,
    samCandidatesLength: sam.candidates.length,
    samIsRunning: sam.isRunning,
    aiRunning,
    isSubmittingTask,
    bulkUpdatePending: bulkUpdateMut.isPending,
    online,
    queueCount,
    isLocked,
    showAnnotationComments: s.workbenchConfig.common.showAnnotationComments,
    discussionDraftStore,
    canvasDraft: s.canvasDraft,
    beginCanvasDraft: s.beginCanvasDraft,
    releaseCanvasDraft: s.releaseCanvasDraft,
    consumeCanvasResult: s.consumeCanvasResult,
    currentTaskIdRef,
    maskNavigationGuardRef,
    workspaceCommands,
    videoCollaborationEnabled,
    activeVideoSegmentId,
    cancelVideoIssueNavigation,
    requestVideoSelectionReady,
    handleSelectBox,
  });

  useEffect(() => {
    if (!currentSceneMode || !activeSceneId || !s.selectedId) return;
    if (stageKind === "3d" && activeSceneTemporalScope !== "track") return;
    if (stageKind === "3d" && isCamera2DActive && multimodalCameraRole) {
      const selected = visibleAnnotationsData.find(
        (ann) =>
          ann.id === s.selectedId &&
          ann.sensor_role === multimodalCameraRole &&
          ann.scene_track_id != null &&
          Boolean(ann.track_id),
      );
      const trackId = selected?.track_id;
      if (!selected || !trackId || !selected.scene_track_id) return;
      const ownership = resolveCamera2DOwnershipKind(
        selected,
        multimodalBridge?.primarySceneTrackIds ?? new Set<string>(),
        multimodalBridge?.primaryTrackIds,
        multimodalBridge?.ownerSensorRoleByTrackId,
      );
      if (ownership !== "standalone-track") return;
      const nextNumber = sceneTrackNumbers.get(trackId) ?? null;
      s.setStickySceneTrack((prev) =>
        prev &&
        prev.sceneId === activeSceneId &&
        prev.trackId === trackId &&
        prev.sceneTrackId === selected.scene_track_id &&
        prev.className === selected.class_name &&
        prev.trackNumber === nextNumber &&
        prev.ownerSensorRole === multimodalCameraRole
          ? prev
          : {
              sceneId: activeSceneId,
              trackId,
              sceneTrackId: selected.scene_track_id,
              className: selected.class_name,
              trackNumber: nextNumber,
              ownerSensorRole: multimodalCameraRole,
            },
      );
      return;
    }
    const selected = visibleAnnotationsData.find(
      (ann) =>
        ann.id === s.selectedId &&
        Boolean(ann.track_id) &&
        (ann.sensor_role == null || ann.sensor_role === ""),
    );
    const trackId = selected?.track_id;
    if (!selected || !trackId) return;
    const nextNumber = sceneTrackNumbers.get(trackId) ?? null;
    s.setStickySceneTrack((prev) =>
      prev &&
      prev.sceneId === activeSceneId &&
      prev.trackId === trackId &&
      (prev.sceneTrackId ?? null) === (selected.scene_track_id ?? null) &&
      prev.className === selected.class_name &&
      prev.trackNumber === nextNumber &&
      (prev.ownerSensorRole ?? null) === null
        ? prev
        : {
            sceneId: activeSceneId,
            trackId,
            sceneTrackId: selected.scene_track_id ?? null,
            className: selected.class_name,
            trackNumber: nextNumber,
            ownerSensorRole: null,
          },
    );
  }, [
    activeSceneId,
    activeSceneTemporalScope,
    currentSceneMode,
    isCamera2DActive,
    multimodalBridge,
    multimodalCameraRole,
    s,
    sceneTrackNumbers,
    stageKind,
    visibleAnnotationsData,
  ]);

  const sceneQueueContext = useMemo(() => {
    if (!sceneTimelineSnapshot) return null;
    const frameIndexByTaskId = new Map<string, number>();
    for (const frame of sceneTimelineSnapshot.frames) {
      if (frame.task_id) frameIndexByTaskId.set(frame.task_id, frame.frame_index);
    }
    return {
      sceneName: sceneTimelineSnapshot.sceneName,
      frameCount: sceneTimelineSnapshot.frameCount,
      frameIndexByTaskId,
    };
  }, [sceneTimelineSnapshot]);

  const [pluginPanelContentVisible, setPluginPanelContentVisible] = useState(false);
  const pluginWorkspaceContext = `${mode}:${stageKind}` as const;
  const { pluginLayout } = workspaceUi.workspaceState;
  const currentPluginLayout =
    pluginLayout?.context === pluginWorkspaceContext && pluginLayout.userId === meUserId
      ? pluginLayout
      : undefined;
  const handlePluginHostChange = useCallback((state: WorkspacePluginHostState) => {
    workspaceCommands.current?.setPluginHostState(state);
  }, []);

  const handlePluginFocusAnnotation = useCallback(
    async (annotationId: string, targetFrame?: number | null): Promise<boolean> => {
      if (!taskId) return false;
      const target = visibleAnnotationsData.find(
        (ann) => ann.id === annotationId && ann.task_id === taskId,
      );
      if (!target) return false;

      if (isVideoTask) {
        if (
          videoDomain.videoCollaborationEnabled &&
          videoDomain.activeVideoSegmentId &&
          target.video_segment_id !== videoDomain.activeVideoSegmentId
        ) {
          return false;
        }
        cancelVideoIssueNavigation();
        const isCurrent = () => true;
        if (typeof targetFrame === "number" && Number.isInteger(targetFrame)) {
          const maxFrames = Math.max(1, videoFrameCount || 1);
          if (targetFrame < 0 || targetFrame >= maxFrames) return false;
          const seekResult = await requestVideoIssueFrame(targetFrame, isCurrent, {
            recordHistory: false,
          });
          if (seekResult.status === "cancelled") return false;
        }
        const selected = await requestVideoSelectionReady(annotationId, isCurrent);
        if (!selected) return false;
        videoControlsRef.current?.focusObject(annotationId);
        return true;
      }

      if (imageActions.hasManualDraft || maskCompareInteractionBlocked) {
        return false;
      }
      if (needsMaskLeaveGuard) {
        const ok = await maskNavigationGuardRef.current();
        if (!ok) return false;
      }
      handleSelectBox(annotationId);
      return true;
    },
    [
      cancelVideoIssueNavigation,
      handleSelectBox,
      imageActions.hasManualDraft,
      isVideoTask,
      maskCompareInteractionBlocked,
      maskNavigationGuardRef,
      needsMaskLeaveGuard,
      requestVideoIssueFrame,
      requestVideoSelectionReady,
      taskId,
      videoControlsRef,
      videoDomain.activeVideoSegmentId,
      videoDomain.videoCollaborationEnabled,
      videoFrameCount,
      visibleAnnotationsData,
    ],
  );

  const handlePluginSeekFrame = useCallback(
    async (targetFrame: number): Promise<boolean> => {
      if (!isVideoTask || !taskId) return false;
      const maxFrames = Math.max(1, videoFrameCount || 1);
      if (!Number.isInteger(targetFrame) || targetFrame < 0 || targetFrame >= maxFrames) {
        return false;
      }
      cancelVideoIssueNavigation();
      const result = await requestVideoIssueFrame(targetFrame, () => true, {
        recordHistory: false,
      });
      return result.status !== "cancelled" && result.status !== "unavailable";
    },
    [cancelVideoIssueNavigation, isVideoTask, requestVideoIssueFrame, taskId, videoFrameCount],
  );

  const handlePluginProposalCommitted = useCallback(
    (result: import("@/api/pluginUi").PluginUiProposalCommitResponse) => {
      if (!taskId) return;
      if (result.kind === "propose_candidates" && result.acceptance_key) {
        history.push({
          kind: "acceptance",
          acceptanceKey: result.acceptance_key,
          videoSegmentId: isVideoTask ? videoDomain.activeVideoSegmentId : null,
          resultVersions: result.result_versions ?? {},
          restoreExpiresAt: result.restore_expires_at ?? undefined,
        });
        void queryClient.invalidateQueries({ queryKey: ["annotations", taskId] });
      } else if (result.kind === "patch_selected_attributes") {
        history.recordPluginAttributeCommit(result);
      }
    },
    [history, isVideoTask, queryClient, taskId, videoDomain.activeVideoSegmentId],
  );

  const handlePluginProposalConflict = useCallback(() => {
    if (!taskId) return;
    void queryClient.invalidateQueries({ queryKey: ["annotations", taskId] });
  }, [queryClient, taskId]);

  const canProposePluginChanges =
    mode === "annotate" &&
    !isLocked &&
    currentProject?.ai_interactive_enabled !== false &&
    Boolean(taskId);

  const pluginSelectedAnnotationIds = useMemo(
    () => (s.selectedIds.length > 0 ? s.selectedIds : s.selectedId ? [s.selectedId] : []),
    [s.selectedId, s.selectedIds],
  );

  const activeMask = sam.candidates[sam.activeIdx];
  const [displayedImageIdentity, setDisplayedImageIdentity] = useState<string | null>(null);
  const pluginBridge = useWorkbenchPluginBridge({
    nativeMask:
      activeMask?.type === "mask" &&
      !activeMask.refineSource &&
      activeMask.frameIndex === (isVideoTask ? s.videoFrameIndex : null) &&
      interactiveAi.samMaskCandidates.records.some((record) => record.id === activeMask.id)
        ? activeMask
        : undefined,
    onNativeMaskAccepted: sam.cancel,
    userId: meUserId,
    projectId,
    taskId,
    displayedImageSha256:
      !scenePlaybackActive && displayedImageIdentity === workbenchImageSource?.identity
        ? verifiedSha256
        : null,
    workspaceContext: pluginWorkspaceContext,
    frameIndex: isVideoTask ? s.videoFrameIndex : null,
    videoSegmentId: isVideoTask ? videoDomain.activeVideoSegmentId : null,
    selectedAnnotationIds: pluginSelectedAnnotationIds,
    annotations: visibleAnnotationsData,
    canEdit: canProposePluginChanges,
    panelVisible: pluginPanelContentVisible && !!currentPluginLayout,
    detachedPanelKeys: currentPluginLayout?.detachedPanelKeys,
    pluginHost: currentPluginLayout?.pluginHost,
    onPluginHostChange: handlePluginHostChange,
    onFocusAnnotation: handlePluginFocusAnnotation,
    onSeekFrame: handlePluginSeekFrame,
    onProposalCommitted: handlePluginProposalCommitted,
    onProposalConflict: handlePluginProposalConflict,
    onProposalReconcile: handlePluginProposalConflict,
  });
  const availablePluginPanelKeys = useMemo(
    () =>
      stageKind !== "3d" && pluginBridge.panelsLoaded
        ? pluginBridge.availablePanels.map(pluginPanelKey)
        : [],
    [stageKind, pluginBridge.panelsLoaded, pluginBridge.availablePanels],
  );

  if (
    isProjectLoading ||
    waitingForTaskList ||
    (shouldLoadDirectTask &&
      directTaskQuery.isLoading &&
      !pendingDiscussionTaskSwitch &&
      !hasRetainedTask)
  ) {
    return { kind: "loading" };
  }

  if (!currentProject) {
    if (isQueryPaused(projectQuery)) return { kind: "paused", resource: "项目信息", onBack };
    return {
      kind: "empty",
      icon: "warning",
      message: "项目不存在或无访问权限",
      onBack,
    };
  }

  if (!task) {
    const discussionError =
      discussionTaskError ??
      (discussionRequest.status === "invalid" ? discussionRequest.message : null);
    if (discussionError) {
      return { kind: "empty", icon: "warning", message: discussionError, onBack };
    }

    if (shouldLoadDirectTask) {
      if (directTaskQuery.isError || directTaskQuery.data) {
        return {
          kind: "empty",
          icon: "warning",
          message: directTaskQuery.isError ? "任务不存在或无访问权限" : "任务不属于当前项目",
          onBack,
        };
      }
      if (isQueryPaused(directTaskQuery)) return { kind: "paused", resource: "目标任务", onBack };
      return { kind: "loading" };
    }

    if (taskListData === undefined) {
      if (isQueryPaused(taskListQuery)) return { kind: "paused", resource: "任务列表", onBack };
      if (taskListQuery.isError) {
        return {
          kind: "task-list-error",
          error: taskListQuery.error,
          onRetry: () => void taskListQuery.refetch(),
          onBack,
        };
      }
    } else if (tasks.length === 0) {
      return { kind: "empty", icon: "inbox", message: "该项目暂无任务", onBack };
    }
    return { kind: "loading" };
  }

  const dialogProps = buildWorkbenchDialogProps({
    projectId,
    taskId,
    meUserId,
    stageKind,
    isVideoTask,
    currentProject,
    videoFrameIndex: s.videoFrameIndex,
    selectedId: s.selectedId,
    selectedIds: s.selectedIds,
    visibleAnnotationsData,
    nativeMaskTrackLocallyLocked: maskMutations.nativeMaskTrackLocallyLocked,
    currentVideoSegment,
    workspaceCommands,
    videoDomain,
    aiRouting,
    interactiveAi,
    maskDomain,
    workspaceUi,
    requestVideoReviewFrame,
    hasPendingMaskDraft,
    samClassPickerActive: imageActions.samClassPickerActive,
    secondaryEligible,
    secondaryCapabilitiesLength: secondaryCapabilities.length,
    diffMode: modeState.diffMode,
    aiBoxes,
    aiRequestStatus: aiRequest.presentation.status,
    batchEligibleCount,
    issuePins,
    issueNavigation,
    retryIssueNavigation,
  });

  const layout = buildWorkbenchLayoutProps({
    mode,
    isPersonal,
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
    contentBlockedPending: imageReadPending,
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
    onSceneContextChange: setSceneHeaderContext,
    sceneTimelineSnapshot,
    onSceneTimelineSnapshotChange: setSceneTimelineSnapshot,
    sceneTrackNumbers,
    lidarScopes,
    activeSceneTemporalScope,
    onSetActiveSceneTemporalScope: setActiveSceneTemporalScope,
    multimodalSurface: stageKind === "3d" ? multimodalSurface : undefined,
    hasEnabledCamera2DUnits,
    onOpenProjectToolSettings: handleOpenProjectToolSettings,
    onMultimodalCameraRolesChange: handleMultimodalCameraRolesChange,
    multimodalBridge,
    onMultimodalBridgeChange: setMultimodalBridge,
    allVisibleTaskAnnotations,
    inspectorUserBoxes,
    recordRecentClass,
    activeStickySceneTrack,
    onDetachStickySceneTrack: () => s.setStickySceneTrack(null),
    sceneQueueContext,
    onImagePlaybackToggleChange: handleImagePlaybackToggleChange,
    threeDHistoryBridge,
    onThreeDHistoryBridgeChange: setThreeDHistoryBridge,
    threeDTrackActionsBridge,
    onThreeDTrackActionsBridgeChange: setThreeDTrackActionsBridge,
    onThreeDSelectionCardChange: setThreeDSelectionCard,
    threeDViewportStatus,
    onThreeDViewportStatusChange: setThreeDViewportStatus,
    trackWorkbenchRequest,
    onOpenTrackWorkbench: openTrackWorkbench,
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
    imageRasterMasksStatusById: imageRasterMasks.statusById,
    imageRasterMasksRetry: imageRasterMasks.retry,
    fileUrl,
    workbenchImageSource,
    onDisplayedImageChange: pluginBridge.availablePanels.some((panel) => panel.image_analysis)
      ? setDisplayedImageIdentity
      : undefined,
    workbenchImagePreview,
    imageMediaKey,
    blurhash,
    imageWidth,
    imageHeight,
    thumbnailUrl,
    nudgeMap: nudges.preview,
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
    history: nudges.history,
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
    onBulkUpdateAttributes: (ids, patch) => {
      if (!taskId || ids.length === 0) return;
      bulkUpdateMut.mutate({ ids, patch });
    },
    hasMorePredictions: modeState.diffMode !== "final" && !!predictionsInfinite.hasNextPage,
    isFetchingMorePredictions:
      modeState.diffMode !== "final" && predictionsInfinite.isFetchingNextPage,
    onFetchMorePredictions: () => predictionsInfinite.fetchNextPage(),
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
    onPluginPanelVisibilityChange: setPluginPanelContentVisible,
    detachedPluginPanelKeys: currentPluginLayout?.detachedPanelKeys ?? [],
    availablePluginPanelKeys,
  });

  return {
    kind: "ready",
    layout,
    propagateDialog: dialogProps.propagateDialogProps,
    maskCorrectionDialog: dialogProps.maskCorrectionDialogProps,
    conversionDialog: dialogProps.conversionDialogProps,
    trackerReview: dialogProps.trackerReviewProps,
    issueSection: dialogProps.issueSection,
  };
}
