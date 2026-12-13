import { cancelPointCloudFramePrefetch } from "./pointCloudAssetCache";
import { originalOwnerKey } from "@/api/originals";
import { useOriginalAssetOwner } from "./useOriginalAssetOwner";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { CSSProperties } from "react";
import { confirmDialog } from "@/components/ui/decisionDialog";
import { viewportRegionClipPath } from "../../layout/workbenchViewportRegions";
import { createPortal } from "react-dom";
import { useWorkbench3DLayout } from "../../layout/Workbench3DLayoutContext";
import { CameraDockPanel } from "./CameraDockPanel";
import { isWorkbenchInteractionBlocked } from "../../state/workbenchInteractionGuards";

import type {
  CameraPanelState,
  PlaybackDockPreference,
  PointcloudCameraState,
  TriViewFloatState,
  WorkbenchCommonPreferences,
  WorkbenchPointcloudPreferences,
} from "@/api/auth";
import type { AnnotationPayload, AnnotationUpdatePayload } from "@/api/tasks";
import {
  useAnnotations,
  useCreateAnnotation,
  useDeleteAnnotation,
  useUpdateAnnotation,
} from "@/hooks/useTasks";
import { useProject } from "@/hooks/useProjects";
import { useProjectAccess } from "@/hooks/useProjectAccess";
import { useToastStore } from "@/components/ui/Toast";
import { useAuthStore } from "@/stores/authStore";
import { ViewportDisplayHeader } from "../../shell/ViewportDisplayHeader";
import {
  ReviewDiffModeControl,
  ThreeDViewTrailingControls,
} from "../../shell/workbenchDisplayControls";
import type { DiffMode } from "../../modes/types";
import { displayClassName } from "@/pages/Workbench/stage/colors";
import {
  resolveObjectColorForCanvas,
  useObjectColorMode,
} from "@/pages/Workbench/state/objectColorModeStore";
import { buildTrackLabelText, shouldShowLabel } from "@/pages/Workbench/stage/annotationVisual";
import type {
  SceneTemporalScope,
  StickySceneTrack,
  ThreeDTool,
} from "@/pages/Workbench/state/useWorkbenchState";
import { ApiError } from "@/api/client";
import type {
  WorkbenchConfigPatch,
  WorkbenchLayoutPatch,
} from "@/pages/Workbench/state/useWorkbenchConfig";
import type { PointMaskGeometry, SensorCalibration } from "@/types";
import type { PointCloudQualityConfig, PointCloudQualityIssue } from "@/api/pointCloudQuality";
import { usePointCloudQualityIssues } from "@/hooks/usePointCloudQuality";
import { useCameraAnnotationMembers } from "@/hooks/useCameraAnnotationMembers";

import type { FloatingPanelBounds } from "../../shell/useDragMove";
import type { ThreeDSelectionCardModel } from "../../shell/selectionCard/ThreeDSelectionCardContent";
import { useParams } from "react-router-dom";
import {
  markWorkbenchPrimaryAssetReady,
  useWorkbenchSecondaryReady,
} from "../../state/workbenchReadySignal";
import { usePointCloudManifest } from "./usePointCloudManifest";
import {
  type BoxPsr,
  type PointCloudScene,
  type PointMaskSelection,
  type SceneBox,
  type SceneMeasurementPath,
} from "./PointCloudScene";
import { usePointCloudScene } from "./usePointCloudScene";
import { PointMaskBrushStroke } from "./pointMaskBrushStroke";
import type { PointCloudColorMode } from "./geometry/pointcloudFrame";
import { ContextMenu } from "@/components/ui/ContextMenu";
import { openCanvasMenuFromKey, useCanvasContextMenu } from "../../stage/useCanvasContextMenu";
import {
  WORKBENCH_CROSSHAIR_CURSOR,
  WORKBENCH_SELECT_CURSOR,
} from "../../stage/workbenchToolCursor";
import { ClassPickerPopover } from "../../shell/ClassPickerPopover";
import {
  buildThreeDBoxContextMenuItems,
  buildThreeDEmptyContextMenuItems,
} from "./threeDContextMenu";
import { FramePicker, type FramePickerMode } from "./FramePicker";
import TriViewPanel from "./TriViewPanel";
import { ThreeDCameraOverlayLayer } from "./ThreeDCameraOverlayLayer";
import { ThreeDToolBar, type ThreeDTransformMode } from "./ThreeDToolBar";
import { ThreeDViewportNotice, type ThreeDViewportStatusProps } from "./ThreeDViewportStatus";
import { useThreeDDisplayControls } from "./useThreeDDisplayControls";
import { useThreeDNavigation } from "./useThreeDNavigation";
import { useThreeDNeighborAlignment } from "./useThreeDNeighborAlignment";
import { PointCloudQualityPanel } from "./PointCloudQualityPanel";
import type { TriSelected } from "./TriOrthoView";
import {
  TRI_ZOOM_DEFAULT,
  clampTriZoom,
  panOverviewOffset,
  translatePsrCenter,
  type Psr,
  type TriView,
} from "./geometry/triview";
import { flipBoxHeading, psrToCorners } from "./geometry/box3d";
import {
  resolvePointMaskDrawConflict,
  type PointMaskDepthGate,
  type PointMaskDrawConflictMode,
} from "./geometry/pointMaskOps";
import {
  readProjectClassSizeOverrides,
  resolveClassBox3DSize,
  writeProjectClassSizeOverride,
  type Box3DSizeTuple,
} from "./geometry/box3dTemplates";
import {
  syncStableSceneTrackNumbers,
  type SceneTrackOrderEntry,
} from "./geometry/sceneTrackNumbers";
import { cameraAnchor, type Anchor } from "./geometry/cameraAnchor";
import {
  adjustColors,
  isNeutralAdjust,
  type CameraSample,
  type ColorAdjust,
} from "./geometry/colorize";
import { colorizePointsAsync } from "./geometry/pointcloudCompute";
import { retainPointCloudComputeSession } from "./geometry/pointCloudComputeSession";
import {
  prepareCameraTextureResources,
  type CameraTextureResources,
} from "./rendering/cameraTextureResources";
import { projectPoints } from "./geometry/projection";
import type { ScreenPoint } from "./geometry/pointInPolygon";
import {
  MAX_MEASUREMENT_ANCHORS,
  MAX_MEASUREMENT_PATHS,
  summarizeMeasurement,
  type MeasurementAnchor,
  type MeasurementPath,
} from "./geometry/measurement";
import { fitSize, fitBottom, fitYaw, fitSizeAndBottom, psrFromPoints } from "./geometry/autofit";
import { centralRay, fitCameraSeedBox, type SeedRect } from "./geometry/frustum";
import {
  applyConventionToPsr,
  applyConventionToExtrinsic,
  type LidarAxisConvention,
  unapplyConventionToPsr,
} from "./geometry/axisConvention";
import { box3dAttributeSchema } from "./geometry/box3dAttributes";
import { pasteOffsetPayload, serializeBox3D, type ClipboardBox3D } from "./geometry/box3dClipboard";
import { useThreeDHistory } from "./useThreeDHistory";
import {
  buildPointcloudLegacyMigration,
  finishPointcloudLegacyMigration,
  isCrossFrameOverlayK,
  isPointMaskSelectMode,
} from "./pointcloudPreferenceStorage";
import { usePsrPatchPipeline } from "./usePsrPatchPipeline";
import { useCameraPanels } from "./useCameraPanels";
import { resolveWorkbenchPerformanceTier } from "../../state/performanceTier";
import { useElementStyle } from "@/components/ui/useElementStyle";
import type { SceneHeaderContext } from "../../playback/playbackDockModel";
import {
  resolveSceneTrackJumpTargets,
  type SceneTimelineSnapshot,
} from "../../playback/sceneTrackContext";
import { TrackContextBar, type TrackContextAction } from "../../shell/TrackContextBar";
import type { TrackWorkbenchOpenRequest } from "../../shell/TrackWorkbenchPanel";
import { shortTrackId } from "../../stage/videoStageGeometry";
import { ThreeDPlaybackDock } from "./ThreeDPlaybackDock";
import {
  emitPointCloudFrameDisplayed,
  extractOriginalContentId,
  markPointCloudPaint,
} from "./pointCloudTiming";
import { useUnifiedWebGpuExperiment } from "../../engine-gpu/unifiedGpuExperiment";
import type { CuboidFitMode } from "../../engine-gpu/cuboidFitCompute";
import { pointCloudRendererModeFromExperiment } from "./rendering/pointCloudRenderer";

const SensorCalibrationSheet = lazy(() =>
  import("./SensorCalibrationSheet").then((module) => ({ default: module.SensorCalibrationSheet })),
);

const ROOT = "flex flex-col size-full min-h-0 bg-transparent";
const VIEWPORT_WRAP = "relative flex-1 min-h-0 [--top-toolbar-height:48px]";
const VIEWPORT = "absolute inset-0";
const PLACING = "cursor-crosshair";
const CREATION_BLOCKED = "cursor-wait";
const BOX_SELECT_RECT =
  "absolute left-[var(--rect-l)] top-[var(--rect-t)] w-[var(--rect-w)] h-[var(--rect-h)] z-local-3 pointer-events-none border border-canvas-selection bg-canvas-selection/10 opacity-50";
const POINT_MASK_PATH_PREVIEW = "absolute inset-0 z-local-3 size-full pointer-events-none";
const BTN =
  "appearance-none px-2.5 py-1 rounded-sm border border-border bg-background text-foreground cursor-pointer text-sm hover:border-strong hover:text-foreground disabled:text-muted-foreground/65 disabled:cursor-not-allowed disabled:opacity-65";
const MISMATCH_BANNER =
  "absolute top-[calc(var(--top-toolbar-height)+24px)] left-3 z-local-4 flex flex-wrap items-center gap-2 max-w-[min(640px,calc(100%-24px))] px-2.5 py-1.5 text-status-caution text-sm bg-card border border-status-caution rounded-md shadow-sm";
const QUALITY_PANEL_WIDTH = 360;
import {
  CAMERA_STACK_VISIBLE,
  LIDAR_TOOL_UNIT,
  POINT_MASK_TOOL_UNIT,
  SEED_FALLBACK_RANGE_M,
  boxGeometryFromPsr,
  frontCameraForward,
  enlargedCameraNavigationDirection,
  geometryConvention,
  isPsrFieldBad,
  isReadOnlyBlockedThreeDKey,
  loadCameraSample,
  psrToForm,
  resolveBox3dDefaultSize,
  selectDeletableThreeDAnnotations,
  type PsrField,
} from "./ThreeDWorkbench.helpers";

const DEFAULT_TRI_ZOOM_BY_VIEW: Record<TriView, number> = {
  top: TRI_ZOOM_DEFAULT,
  side: TRI_ZOOM_DEFAULT,
  front: TRI_ZOOM_DEFAULT,
};

export interface ThreeDHistoryBridge {
  canUndo: boolean;
  canRedo: boolean;
  undo: () => void;
  redo: () => void;
}

export interface ThreeDTrackActionsBridge {
  openTrackOps: (trackId: string) => void;
  togglePlayObjectLoop: (trackId: string) => void;
  activeLoopTrackId: string | null;
}

interface ThreeDWorkbenchProps {
  taskId: string | null;
  readOnly?: boolean;
  playbackActive?: boolean;
  onPlaybackActiveChange?: (active: boolean) => void;
  playbackBlockedReason?: string | null;
  selectedId: string | null;
  selectedIds: string[];
  onSelectBox: (id: string | null, opts?: { shift?: boolean }) => void;
  activeClass: string;
  threeDTool: ThreeDTool;
  onSetThreeDTool: (t: ThreeDTool) => void;
  temporalScope?: SceneTemporalScope;
  activeStickyTrack?: StickySceneTrack | null;
  onDetachStickyTrack?: () => void;
  onCrossFramePropagate: (direction: "next" | "prev") => void;
  onCrossFramePropagateBatch: (direction: "next" | "prev") => void;
  onCrossFramePropagateToTask: (targetTaskId: string, targetFrameIndex: number) => void;
  onCrossFrameInterpolate: (trackId: string, toTaskId: string) => void;
  onNavigateSceneFrame: (targetTaskId: string) => Promise<boolean>;
  rightSidebarOpen: boolean;
  rightSidebarWidth: number;
  triViewFloat: TriViewFloatState;
  cameraPanels: Record<string, CameraPanelState>;
  pointcloudCamera: PointcloudCameraState | null;
  playbackDock?: PlaybackDockPreference;
  onWorkbenchLayoutChange: (patch: WorkbenchLayoutPatch) => void;
  workbenchCommon: WorkbenchCommonPreferences;
  workbenchPointcloud: WorkbenchPointcloudPreferences;
  workbenchConfigLoaded: boolean;
  onWorkbenchConfigChange: (patch: WorkbenchConfigPatch) => void;
  onWorkbenchConfigUpdate: (patch: WorkbenchConfigPatch) => Promise<void>;
  box3dDefaultSize?: [number, number, number] | null;
  onHistoryBridgeChange?: (bridge: ThreeDHistoryBridge | null) => void;
  onTrackActionsBridgeChange?: (bridge: ThreeDTrackActionsBridge | null) => void;
  onSelectionCardChange?: (model: ThreeDSelectionCardModel | null) => void;
  onViewportStatusChange?: (status: ThreeDViewportStatusProps | null) => void;
  onSceneContextChange?: (ctx: SceneHeaderContext | null) => void;
  onSceneTimelineSnapshotChange?: (snapshot: SceneTimelineSnapshot | null) => void;
  onOpenTrackWorkbench?: (request?: TrackWorkbenchOpenRequest) => void;
  reviewDiffMode?: DiffMode;
  onSetReviewDiffMode?: (mode: DiffMode) => void;
}

export function ThreeDWorkbench({
  taskId,
  readOnly: taskReadOnly = false,
  playbackActive = false,
  onPlaybackActiveChange,
  playbackBlockedReason: shellPlaybackBlockedReason,
  selectedId,
  selectedIds,
  onSelectBox,
  activeClass,
  threeDTool,
  onSetThreeDTool,
  temporalScope = "track",
  activeStickyTrack = null,
  onDetachStickyTrack,
  onCrossFramePropagate,
  onCrossFramePropagateBatch,
  onCrossFramePropagateToTask,
  onCrossFrameInterpolate,
  onNavigateSceneFrame,
  cameraPanels,
  pointcloudCamera,
  playbackDock,
  onWorkbenchLayoutChange,
  workbenchCommon,
  workbenchPointcloud,
  workbenchConfigLoaded,
  onWorkbenchConfigChange,
  onWorkbenchConfigUpdate,
  box3dDefaultSize,
  onHistoryBridgeChange,
  onTrackActionsBridgeChange,
  onSelectionCardChange,
  onViewportStatusChange,
  onSceneContextChange,
  onSceneTimelineSnapshotChange,
  onOpenTrackWorkbench,
  reviewDiffMode,
  onSetReviewDiffMode,
}: ThreeDWorkbenchProps) {
  const objectColorState = useObjectColorMode();
  const stageRootRef = useRef<HTMLDivElement>(null);
  const [playbackDisplayTarget, setPlaybackDisplayTarget] = useState<{
    taskId: string;
    annotationId: string | null;
  } | null>(null);
  const playbackDisplayTargetRef = useRef<{
    taskId: string;
    annotationId: string | null;
  } | null>(null);
  const [committingTarget, setCommittingTarget] = useState<{
    taskId: string;
    annotationId: string | null;
  } | null>(null);
  const pendingTimelineSelectionRef = useRef<{
    taskId: string;
    annotationId: string | null;
    trackId?: string | null;
  } | null>(null);
  const pauseCommitIdRef = useRef(0);
  const committingPauseRef = useRef(false);
  const onPlaybackActiveChangeRef = useRef(onPlaybackActiveChange);
  onPlaybackActiveChangeRef.current = onPlaybackActiveChange;
  useEffect(
    () => () => {
      if (committingPauseRef.current) {
        committingPauseRef.current = false;
        onPlaybackActiveChangeRef.current?.(false);
      }
    },
    [],
  );
  const handlePlaybackActiveChange = useCallback(
    (nextActive: boolean) => {
      if (nextActive) {
        pauseCommitIdRef.current += 1;
        committingPauseRef.current = false;
        setCommittingTarget(null);
        onPlaybackActiveChange?.(true);
        return;
      }
      const target = playbackDisplayTargetRef.current;
      playbackDisplayTargetRef.current = null;
      setPlaybackDisplayTarget(null);
      if (target && target.taskId !== taskId) {
        const commitId = ++pauseCommitIdRef.current;
        committingPauseRef.current = true;
        setCommittingTarget(target);
        pendingTimelineSelectionRef.current = target;
        void onNavigateSceneFrame(target.taskId).then(
          (allowed) => {
            if (!allowed && pendingTimelineSelectionRef.current === target) {
              pendingTimelineSelectionRef.current = null;
            }
            if (pauseCommitIdRef.current === commitId) {
              committingPauseRef.current = false;
              if (!allowed) {
                setCommittingTarget((current) => (current === target ? null : current));
              }
              onPlaybackActiveChange?.(false);
            }
          },
          () => {
            if (pendingTimelineSelectionRef.current === target) {
              pendingTimelineSelectionRef.current = null;
            }
            if (pauseCommitIdRef.current === commitId) {
              committingPauseRef.current = false;
              setCommittingTarget((current) => (current === target ? null : current));
              onPlaybackActiveChange?.(false);
            }
          },
        );
        return;
      }
      if (!committingPauseRef.current) {
        onPlaybackActiveChange?.(false);
      }
    },
    [onNavigateSceneFrame, onPlaybackActiveChange, taskId],
  );
  const effectiveTaskId = playbackDisplayTarget?.taskId ?? committingTarget?.taskId ?? taskId;
  const readOnly = taskReadOnly || playbackActive || committingTarget !== null;
  const [fittingSaveTasks, setFittingSaveTasks] = useState<ReadonlySet<string>>(() => new Set());
  const fittingSavePending = taskId !== null && fittingSaveTasks.has(taskId);
  const writeAllowedRef = useRef(!readOnly);
  writeAllowedRef.current = !readOnly && !fittingSavePending;
  const fitRequestRef = useRef<symbol | null>(null);
  useEffect(() => {
    if (!readOnly) return;
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (
        target?.closest(
          'input, textarea, select, [contenteditable="true"], [role="dialog"], [role="menu"], [role="tab"], [data-workbench-layout-control], [data-scene-timeline], [data-playback-dock]',
        )
      )
        return;
      if (!isReadOnlyBlockedThreeDKey(event)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (playbackActive) handlePlaybackActiveChange(false);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [handlePlaybackActiveChange, playbackActive, readOnly]);
  const dockLayout = useWorkbench3DLayout();
  const [cameraResetKey, setCameraResetKey] = useState(0);
  const originalOwner = useOriginalAssetOwner();
  useEffect(() => {
    const release = retainPointCloudComputeSession();
    return () => {
      cancelPointCloudFramePrefetch();
      release();
    };
  }, [originalOwner]);
  const manifestQuery = usePointCloudManifest(effectiveTaskId, true);
  const { data: manifest, isLoading, error } = manifestQuery;
  const retainedManifestRef = useRef({ owner: originalOwner, manifest });
  if (retainedManifestRef.current.owner !== originalOwner)
    retainedManifestRef.current = { owner: originalOwner, manifest: undefined };
  if (manifest) retainedManifestRef.current = { owner: originalOwner, manifest };
  const displayManifest = manifest ?? retainedManifestRef.current.manifest;
  const pushToast = useToastStore((st) => st.push);
  const userId = useAuthStore((s) => s.user?.id ?? null);
  const userRole = useAuthStore((s) => s.user?.role ?? null);
  const axisConvention: LidarAxisConvention = manifest?.axis_convention ?? "iso_8855";
  useEffect(() => {
    if (manifest?.scene_id) {
      console.debug("[3D] scene info", {
        scene_id: manifest.scene_id,
        scene_name: manifest.scene_name,
        frame_index: manifest.frame_index,
        scene_total_frames: manifest.scene_total_frames,
      });
    }
  }, [
    manifest?.scene_id,
    manifest?.scene_name,
    manifest?.frame_index,
    manifest?.scene_total_frames,
  ]);
  const axisConventionRef = useRef<LidarAxisConvention>(axisConvention);
  axisConventionRef.current = axisConvention;
  const viewportWrapRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const sceneRef = useRef<PointCloudScene | null>(null);
  const unifiedGpuEnabled = useUnifiedWebGpuExperiment();
  const rendererMode = pointCloudRendererModeFromExperiment(unifiedGpuEnabled);
  const performanceConfig = useMemo(
    () => resolveWorkbenchPerformanceTier(workbenchCommon.performanceTier),
    [workbenchCommon.performanceTier],
  );
  const defaultBoxSize = useMemo(
    () => resolveBox3dDefaultSize(box3dDefaultSize),
    [box3dDefaultSize],
  );
  const [triFloatBounds, setTriFloatBounds] = useState<FloatingPanelBounds | null>(null);
  const pointSize = workbenchPointcloud.pointSize;
  const colorizeOn = workbenchPointcloud.colorizeWithCamera;
  const [baseColorMode, setBaseColorMode] =
    useState<Exclude<PointCloudColorMode, "camera_rgb">>("height");
  const colorAdjust: ColorAdjust = useMemo(
    () => ({
      contrast: workbenchPointcloud.colorizeContrast,
      brightness: workbenchPointcloud.colorizeBrightness,
      gamma: workbenchPointcloud.colorizeGamma,
    }),
    [
      workbenchPointcloud.colorizeBrightness,
      workbenchPointcloud.colorizeContrast,
      workbenchPointcloud.colorizeGamma,
    ],
  );
  const depthOn = workbenchPointcloud.showDepthHint;
  const persistedPointMaskSelectMode = isPointMaskSelectMode(
    workbenchPointcloud.pointMaskSelectMode,
  )
    ? workbenchPointcloud.pointMaskSelectMode
    : "rect";
  const [pointMaskBrushActive, setPointMaskBrushActive] = useState(false);
  const pointMaskSelectMode = pointMaskBrushActive ? "brush" : persistedPointMaskSelectMode;
  const [pointMaskDrawMode, setPointMaskDrawMode] =
    useState<PointMaskDrawConflictMode>("unlabeled_only");
  const [pointMaskDepthGate, setPointMaskDepthGate] = useState<PointMaskDepthGate>({
    enabled: false,
    minDepthM: 1,
    maxDepthM: 35,
  });
  const [pointMaskBrushRadiusPx, setPointMaskBrushRadiusPx] = useState(28);
  const [regionGrowRadiusM, setRegionGrowRadiusM] = useState(0.45);
  const overlayEnabled =
    workbenchCommon.crossFrameOverlayEnabled ?? workbenchCommon.crossFrameOverlayK > 0;
  const overlayFrameK = isCrossFrameOverlayK(workbenchCommon.crossFrameOverlayK)
    ? Math.max(workbenchCommon.crossFrameOverlayK, 1)
    : 1;
  const overlayK = overlayEnabled ? overlayFrameK : 0;
  const overlayScope = workbenchCommon.crossFrameOverlayScope === "all" ? "all" : "selected";
  const pointOverlayOn = workbenchPointcloud.neighborPointOverlay;
  const pointOverlayFrameK =
    workbenchPointcloud.neighborPointOverlayK === 2 ||
    workbenchPointcloud.neighborPointOverlayK === 3
      ? workbenchPointcloud.neighborPointOverlayK
      : 1;
  const pointOverlayK = pointOverlayOn ? pointOverlayFrameK : 0;
  const neighborPointCull: "keep" | "cull" | "align" =
    workbenchPointcloud.neighborPointCull === "cull"
      ? "cull"
      : workbenchPointcloud.neighborPointCull === "align"
        ? "align"
        : "keep";
  const [neighborCulledCount, setNeighborCulledCount] = useState(0);
  const [neighborMovedCount, setNeighborMovedCount] = useState(0);
  const [pointCloudViewMode, setPointCloudViewMode] = useState<"orbit" | "bev">("orbit");
  const [colorizing, setColorizing] = useState(false);
  const cameraTextureResourcesRef = useRef<CameraTextureResources | null>(null);
  const colorizedRawRef = useRef<Float32Array | null>(null);
  const adjustedColorBufferRef = useRef<Float32Array | null>(null);
  const [enlargedRole, setEnlargedRole] = useState<string | null>(null);
  const [calibrationSheetOpen, setCalibrationSheetOpen] = useState(false);
  const [seedMode, setSeedMode] = useState(false);
  const [manualBboxMode, setManualBboxMode] = useState(false);
  const [boxCreationSaving, setBoxCreationSaving] = useState(false);
  const [boxCreationIssue, setBoxCreationIssue] = useState<string | null>(null);
  const boxCreationInFlightRef = useRef(false);
  const boxCreationRevisionRef = useRef(0);
  const taskIdRef = useRef(taskId);
  taskIdRef.current = taskId;
  const [pointMaskPolygonPoints, setPointMaskPolygonPoints] = useState<ScreenPoint[]>([]);
  const [pointMaskCursor, setPointMaskCursor] = useState<ScreenPoint | null>(null);
  const finishPointMaskPolygonRef = useRef<(subtract: boolean) => void>(() => undefined);
  const [measurementDraft, setMeasurementDraft] = useState<MeasurementAnchor[]>([]);
  const [completedMeasurements, setCompletedMeasurements] = useState<MeasurementPath[]>([]);
  const measurementIdRef = useRef(0);

  const annotationsQuery = useAnnotations(effectiveTaskId ?? undefined);
  const { data: annotations } = annotationsQuery;
  const updateAnnotation = useUpdateAnnotation(taskId ?? undefined);
  const deleteAnnotation = useDeleteAnnotation(taskId ?? undefined);
  const createAnnotation = useCreateAnnotation(taskId ?? undefined);
  const history = useThreeDHistory(taskId, {
    createAnnotation,
    deleteAnnotation,
    updateAnnotation,
  });
  const clipboardRef = useRef<ClipboardBox3D | null>(null);
  const pasteCountRef = useRef(0);
  const annotationsRef = useRef<typeof annotations>(annotations);
  annotationsRef.current = annotations;
  const { canUndo, canRedo, commit: commitHistory, undo, redo } = history;
  const commitHistoryRef = useRef(commitHistory);
  commitHistoryRef.current = commitHistory;
  useEffect(() => {
    if (!onHistoryBridgeChange) return;
    onHistoryBridgeChange({
      canUndo: !readOnly && canUndo,
      canRedo: !readOnly && canRedo,
      undo: () => {
        if (!writeAllowedRef.current) return;
        fitRequestRef.current = null;
        void undo();
      },
      redo: () => {
        if (!writeAllowedRef.current) return;
        fitRequestRef.current = null;
        void redo();
      },
    });
    return () => onHistoryBridgeChange(null);
  }, [canRedo, canUndo, onHistoryBridgeChange, readOnly, redo, undo]);

  const { id: routeProjectId } = useParams<{ id: string }>();
  const resolvedProjectId = routeProjectId ?? "";
  const { data: project } = useProject(resolvedProjectId);
  const projectAccess = useProjectAccess(resolvedProjectId || undefined);
  const qualityAllowed = projectAccess.isManager || projectAccess.hasCapability("review.write");
  const qualityCanScanScene = userRole === "super_admin" || project?.owner_id === userId;
  const canManageCalibration = userRole === "super_admin" || project?.owner_id === userId;
  const [qualityPanelOpen, setQualityPanelOpen] = useState(false);
  const qualitySafeFloatBounds = useMemo(() => {
    if (!triFloatBounds || !qualityPanelOpen) return triFloatBounds;
    const margin = triFloatBounds.margin ?? 0;
    return {
      ...triFloatBounds,
      right: Math.max(
        triFloatBounds.left + 200 + margin * 2,
        triFloatBounds.right - QUALITY_PANEL_WIDTH,
      ),
    };
  }, [qualityPanelOpen, triFloatBounds]);
  const secondaryReady = useWorkbenchSecondaryReady(taskId);
  const qualityQueryProjectId =
    qualityAllowed && (secondaryReady || playbackActive) ? resolvedProjectId : "";
  const qualityIssuesQuery = usePointCloudQualityIssues({
    projectId: qualityQueryProjectId,
    sceneId: displayManifest?.scene_id ?? undefined,
    status: "open",
  });
  const qualityMarkers = useMemo(() => {
    const rank = { blocker: 0, warning: 1, info: 2 } as const;
    const markers: Record<number, "blocker" | "warning" | "info"> = {};
    for (const issue of qualityIssuesQuery.data?.items ?? []) {
      if (issue.frame_start == null) continue;
      const end = issue.frame_end ?? issue.frame_start;
      for (let frame = issue.frame_start; frame <= end; frame += 1) {
        const current = markers[frame];
        if (!current || rank[issue.severity] < rank[current]) markers[frame] = issue.severity;
      }
    }
    return markers;
  }, [qualityIssuesQuery.data?.items]);
  const toolBindings = project?.tool_bindings;
  const hasToolBindings = !!toolBindings && Object.keys(toolBindings).length > 0;
  const boxClasses = useMemo(() => {
    const binding = toolBindings?.[LIDAR_TOOL_UNIT];
    if (hasToolBindings && !binding?.enabled) return [];
    return (binding?.classes ?? []).map((c) => c.name);
  }, [hasToolBindings, toolBindings]);
  const pointMaskOwnClasses = useMemo(() => {
    const binding = toolBindings?.[POINT_MASK_TOOL_UNIT];
    if (hasToolBindings && !binding?.enabled) return [];
    return (binding?.classes ?? []).map((c) => c.name);
  }, [hasToolBindings, toolBindings]);
  const pointMaskClasses = pointMaskOwnClasses.length > 0 ? pointMaskOwnClasses : boxClasses;
  const selectedIdSet = useMemo(() => new Set(selectedIds), [selectedIds]);

  const canPlaceBox = !readOnly && boxClasses.length > 0;
  const canPlacePointMask = !readOnly && pointMaskClasses.length > 0;
  const placing = threeDTool === "box" && canPlaceBox;
  const pointMasking = threeDTool === "point-mask" && canPlacePointMask;
  const measuring = threeDTool === "measure";
  const pointMaskPolygonMode = pointMasking && pointMaskSelectMode === "polygon";
  const pointMaskDragMode = pointMasking && pointMaskSelectMode !== "polygon";
  const drawingSelection = placing || pointMasking;
  const boxPlaceClass =
    activeClass && boxClasses.includes(activeClass) ? activeClass : (boxClasses[0] ?? null);
  const [classSizeOverrides, setClassSizeOverrides] = useState<Record<string, Box3DSizeTuple>>(() =>
    readProjectClassSizeOverrides(resolvedProjectId),
  );
  useEffect(() => {
    setClassSizeOverrides(readProjectClassSizeOverrides(resolvedProjectId));
  }, [resolvedProjectId]);
  const activeClassBoxSize = useMemo(
    () => resolveClassBox3DSize(boxPlaceClass, defaultBoxSize, classSizeOverrides),
    [boxPlaceClass, classSizeOverrides, defaultBoxSize],
  );
  const handleChangeActiveClassBoxSize = useCallback(
    (size: Box3DSizeTuple) => {
      if (!boxPlaceClass) return;
      setClassSizeOverrides(writeProjectClassSizeOverride(resolvedProjectId, boxPlaceClass, size));
    },
    [boxPlaceClass, resolvedProjectId],
  );
  const handleResetActiveClassBoxSize = useCallback(() => {
    if (!boxPlaceClass) return;
    setClassSizeOverrides(writeProjectClassSizeOverride(resolvedProjectId, boxPlaceClass, null));
  }, [boxPlaceClass, resolvedProjectId]);
  const pointMaskPlaceClass =
    activeClass && pointMaskClasses.includes(activeClass)
      ? activeClass
      : (pointMaskClasses[0] ?? null);
  const {
    autoCollapseCameras,
    handleCameraPanelPosition,
    handleCameraPanelCollapsed,
    handleResetCameraPanels,
  } = useCameraPanels({ cameraPanels, onWorkbenchLayoutChange, viewportWrapRef });
  const registerLayoutActions = dockLayout?.registerActions;
  const cameraPresentation = dockLayout?.cameraPresentation ?? "floating";
  useEffect(() => {
    registerLayoutActions?.({
      resetCameras: () => {
        if (cameraPresentation === "floating") handleResetCameraPanels();
        else setCameraResetKey((value) => value + 1);
      },
    });
    return () => registerLayoutActions?.(null);
  }, [cameraPresentation, handleResetCameraPanels, registerLayoutActions]);

  useLayoutEffect(() => {
    const viewport = viewportWrapRef.current;
    if (!viewport) return;
    const syncBounds = () => {
      const rect = viewport.getBoundingClientRect();
      const next: FloatingPanelBounds = {
        left: rect.left,
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
        margin: 12,
      };
      setTriFloatBounds((prev) =>
        prev &&
        prev.left === next.left &&
        prev.top === next.top &&
        prev.right === next.right &&
        prev.bottom === next.bottom &&
        prev.margin === next.margin
          ? prev
          : next,
      );
    };
    syncBounds();
    window.addEventListener("resize", syncBounds);
    if (typeof ResizeObserver === "undefined") {
      return () => window.removeEventListener("resize", syncBounds);
    }
    const observer = new ResizeObserver(syncBounds);
    observer.observe(viewport);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", syncBounds);
    };
  }, [dockLayout?.layoutKey]);

  useEffect(() => {
    if (!workbenchConfigLoaded || !userId || typeof window === "undefined") return;
    let cancelled = false;
    let migration;
    try {
      migration = buildPointcloudLegacyMigration(userId, window.localStorage);
    } catch {
      return;
    }
    if (!migration) return;
    if (!migration.patch) {
      finishPointcloudLegacyMigration(migration, window.localStorage);
      return;
    }
    void onWorkbenchConfigUpdate(migration.patch)
      .then(() => {
        if (!cancelled) finishPointcloudLegacyMigration(migration, window.localStorage);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [workbenchConfigLoaded, userId, onWorkbenchConfigUpdate]);

  useEffect(() => {
    if (pointMasking) return;
    setPointMaskPolygonPoints([]);
    setPointMaskCursor(null);
  }, [pointMasking]);

  const [sceneTracks, setSceneTracks] = useState<readonly SceneTrackOrderEntry[] | null>(null);
  const [sceneTimelineSnapshot, setSceneTimelineSnapshot] = useState<SceneTimelineSnapshot | null>(
    null,
  );
  const handleSceneTimelineSnapshotChange = useCallback(
    (snapshot: SceneTimelineSnapshot | null) => {
      setSceneTimelineSnapshot(snapshot);
      onSceneTimelineSnapshotChange?.(snapshot);
    },
    [onSceneTimelineSnapshotChange],
  );
  const trackRegistryRef = useRef<{ sceneKey: string; map: Map<string, number> }>({
    sceneKey: "",
    map: new Map(),
  });

  const [form, setForm] = useState<Record<PsrField, string> | null>(null);

  const [draftPsr, setDraftPsr] = useState<{
    id: string;
    psr: Psr;
    source: "gizmo" | "triview";
  } | null>(null);
  const sceneDraftPsr = draftPsr?.source === "triview" ? draftPsr : null;
  const trackSceneKey = displayManifest?.scene_id ?? manifest?.scene_id ?? taskId ?? "";

  const sceneBoxes = useMemo<SceneBox[]>(() => {
    const trackContent = workbenchCommon.labelContent.track;
    const labelVisibility = workbenchCommon.labelVisibility;
    if (trackRegistryRef.current.sceneKey !== trackSceneKey) {
      trackRegistryRef.current = { sceneKey: trackSceneKey, map: new Map() };
    }
    const frameTrackIds = (annotations ?? [])
      .filter((a) => !a.is_hidden && a.geometry?.type === "box_3d" && a.track_id)
      .map((a) => a.track_id as string);
    const trackNumbers = syncStableSceneTrackNumbers(
      trackRegistryRef.current.map,
      sceneTracks,
      frameTrackIds,
    );

    const list: SceneBox[] = [];
    for (const a of annotations ?? []) {
      if (a.is_hidden) continue;
      const g = a.geometry as {
        type?: string;
        center?: number[];
        size?: number[];
        rotation?: number[];
      };
      if (g?.type !== "box_3d" || !g.center || !g.size || !g.rotation) continue;
      const dp = sceneDraftPsr && sceneDraftPsr.id === a.id ? sceneDraftPsr.psr : null;
      const selected = selectedIdSet.has(a.id);
      const label = shouldShowLabel(selected, labelVisibility)
        ? buildTrackLabelText(
            {
              className: displayClassName(a.class_name),
              trackNumber: a.track_id ? trackNumbers.get(a.track_id) : undefined,
              attributes: (a as { attributes?: Record<string, unknown> | null }).attributes ?? null,
            },
            trackContent,
          )
        : undefined;
      list.push({
        id: a.id,
        center: dp
          ? [dp.center[0], dp.center[1], dp.center[2]]
          : (g.center as [number, number, number]),
        size: dp
          ? [Math.abs(dp.size[0]), Math.abs(dp.size[1]), Math.abs(dp.size[2])]
          : (g.size.map((v) => Math.abs(v)) as [number, number, number]),
        rotation: dp
          ? [dp.rotation[0], dp.rotation[1], dp.rotation[2]]
          : (g.rotation as [number, number, number]),
        color: resolveObjectColorForCanvas(a.track_id ?? a.id, a.class_name, objectColorState),
        selected,
        label,
      });
    }
    return list;
  }, [
    annotations,
    objectColorState,
    sceneTracks,
    trackSceneKey,
    selectedIdSet,
    sceneDraftPsr,
    workbenchCommon.labelContent.track,
    workbenchCommon.labelVisibility,
  ]);

  const boxes = useMemo<SceneBox[]>(() => {
    if (!draftPsr || draftPsr.source !== "gizmo") return sceneBoxes;
    return sceneBoxes.map((box) =>
      box.id === draftPsr.id
        ? {
            ...box,
            center: [draftPsr.psr.center[0], draftPsr.psr.center[1], draftPsr.psr.center[2]],
            size: [
              Math.abs(draftPsr.psr.size[0]),
              Math.abs(draftPsr.psr.size[1]),
              Math.abs(draftPsr.psr.size[2]),
            ],
            rotation: [
              draftPsr.psr.rotation[0],
              draftPsr.psr.rotation[1],
              draftPsr.psr.rotation[2],
            ],
          }
        : box,
    );
  }, [draftPsr, sceneBoxes]);

  const selectedBox = boxes.find((b) => b.id === selectedId) ?? null;
  const selectedAnn = (annotations ?? []).find((a) => a.id === selectedId) ?? null;
  const cameraMembers = useCameraAnnotationMembers(
    taskId,
    selectedAnn?.scene_track_id ?? null,
    selectedAnn?.version ?? null,
    enlargedRole,
  );
  const pendingQualityLocatorRef = useRef<PointCloudQualityIssue | null>(null);
  const handleTimelineNavigate = useCallback(
    async (targetTaskId: string, annotationId: string | null, preferredTrackId?: string | null) => {
      const commitId = ++pauseCommitIdRef.current;
      playbackDisplayTargetRef.current = null;
      setPlaybackDisplayTarget(null);
      const nextTarget = {
        taskId: targetTaskId,
        annotationId,
        trackId: preferredTrackId ?? null,
      };
      if (playbackActive) {
        committingPauseRef.current = true;
        setCommittingTarget(targetTaskId !== taskId ? nextTarget : null);
      } else {
        setCommittingTarget(null);
      }
      pendingTimelineSelectionRef.current = nextTarget;
      try {
        const allowed = await onNavigateSceneFrame(targetTaskId);
        if (!allowed && pendingTimelineSelectionRef.current === nextTarget) {
          pendingTimelineSelectionRef.current = null;
        }
        return allowed;
      } finally {
        if (pauseCommitIdRef.current === commitId) {
          committingPauseRef.current = false;
          setCommittingTarget((current) => (current === nextTarget ? null : current));
          if (playbackActive) onPlaybackActiveChange?.(false);
        }
      }
    },
    [onNavigateSceneFrame, onPlaybackActiveChange, playbackActive, taskId],
  );
  const handleDisplayPlaybackFrame = useCallback(
    async (target: { taskId: string; annotationId: string | null; frameIndex: number }) => {
      const nextTarget = { taskId: target.taskId, annotationId: target.annotationId };
      playbackDisplayTargetRef.current = nextTarget;
      setPlaybackDisplayTarget(nextTarget);
      return true;
    },
    [],
  );
  const prevPlaybackActiveRef = useRef(playbackActive);
  useEffect(() => {
    const wasPlaying = prevPlaybackActiveRef.current;
    prevPlaybackActiveRef.current = playbackActive;
    if (wasPlaying && !playbackActive) {
      const target = playbackDisplayTargetRef.current ?? playbackDisplayTarget;
      playbackDisplayTargetRef.current = null;
      if (playbackDisplayTarget) setPlaybackDisplayTarget(null);
      if (target && target.taskId !== taskId) {
        const commitId = ++pauseCommitIdRef.current;
        setCommittingTarget(target);
        pendingTimelineSelectionRef.current = target;
        void onNavigateSceneFrame(target.taskId).then(
          (allowed) => {
            if (!allowed && pendingTimelineSelectionRef.current === target) {
              pendingTimelineSelectionRef.current = null;
            }
            if (!allowed && pauseCommitIdRef.current === commitId) {
              setCommittingTarget((current) => (current === target ? null : current));
            }
          },
          () => {
            if (pendingTimelineSelectionRef.current === target) {
              pendingTimelineSelectionRef.current = null;
            }
            if (pauseCommitIdRef.current === commitId) {
              setCommittingTarget((current) => (current === target ? null : current));
            }
          },
        );
      }
    }
  }, [onNavigateSceneFrame, playbackActive, playbackDisplayTarget, taskId]);
  useEffect(() => {
    if (committingTarget && taskId === committingTarget.taskId) {
      setCommittingTarget(null);
    }
  }, [committingTarget, taskId]);
  const applyQualityLocatorView = useCallback(
    (issue: PointCloudQualityIssue) => {
      const groundZ = issue.metric.ground_z;
      sceneRef.current?.setQualityGroundPlane(
        issue.locator.auxiliary_layers.includes("ground") && typeof groundZ === "number"
          ? groundZ
          : null,
      );
      if (issue.locator.auxiliary_layers.includes("neighbor_frames")) {
        onWorkbenchConfigChange({
          common: { crossFrameOverlayEnabled: true, crossFrameOverlayK: 1 },
        });
      }
      if (issue.locator.camera) setEnlargedRole(issue.locator.camera);
    },
    [onWorkbenchConfigChange],
  );
  const handleLocateQualityIssue = useCallback(
    (issue: PointCloudQualityIssue) => {
      if (!issue.locator.task_id) {
        pushToast({ msg: "该问题缺少可访问的任务定位器", kind: "warning" });
        return;
      }
      if (issue.locator.task_id === taskId) {
        applyQualityLocatorView(issue);
        onSelectBox(issue.locator.annotation_id);
        return;
      }
      pendingQualityLocatorRef.current = issue;
      void handleTimelineNavigate(issue.locator.task_id, issue.locator.annotation_id).then(
        (allowed) => {
          if (!allowed && pendingQualityLocatorRef.current?.id === issue.id) {
            pendingQualityLocatorRef.current = null;
          }
        },
      );
    },
    [applyQualityLocatorView, handleTimelineNavigate, onSelectBox, pushToast, taskId],
  );
  const handleSelectTimelineTrack = useCallback(
    (targetTrackId: string) => {
      const match = (annotations ?? []).find((ann) => ann.track_id === targetTrackId);
      if (!match) return false;
      onSelectBox(match.id);
      return true;
    },
    [annotations, onSelectBox],
  );
  useEffect(() => {
    const pending = pendingTimelineSelectionRef.current;
    if (!pending || pending.taskId !== taskId || !annotations) return;
    pendingTimelineSelectionRef.current = null;
    if (
      pending.annotationId &&
      annotations.some((annotation) => annotation.id === pending.annotationId)
    ) {
      onSelectBox(pending.annotationId);
    } else if (pending.trackId) {
      const matched = annotations.find((annotation) => annotation.track_id === pending.trackId);
      if (matched) onSelectBox(matched.id);
    }
    const qualityIssue = pendingQualityLocatorRef.current;
    if (qualityIssue?.locator.task_id === taskId) {
      pendingQualityLocatorRef.current = null;
      applyQualityLocatorView(qualityIssue);
    }
  }, [annotations, applyQualityLocatorView, onSelectBox, taskId]);
  const selectedBoxIds = useMemo(
    () => selectedIds.filter((id) => boxes.some((b) => b.id === id)),
    [selectedIds, boxes],
  );
  const multiBoxSelected = selectedBoxIds.length > 1;
  const boxAttributeSchema = useMemo(() => box3dAttributeSchema(toolBindings), [toolBindings]);
  const selectedAnnRef = useRef(selectedAnn);
  selectedAnnRef.current = selectedAnn;
  const selectedClass = selectedAnn?.class_name ?? null;
  const pointMasks = useMemo(
    () => (annotations ?? []).filter((a) => !a.is_hidden && a.geometry?.type === "point_mask_3d"),
    [annotations],
  );
  const selectedPointMask =
    !selectedAnn?.is_hidden && selectedAnn?.geometry?.type === "point_mask_3d"
      ? selectedAnn.geometry
      : null;
  const conventionMismatches = useMemo(() => {
    const mismatches = [];
    for (const ann of annotations ?? []) {
      const g = ann.geometry;
      if (!g || (g.type !== "box_3d" && g.type !== "point_mask_3d")) continue;
      const created = (g as { convention_at_create?: LidarAxisConvention | null })
        .convention_at_create;
      if (created && created !== axisConvention) mismatches.push({ ann, convention: created });
    }
    return mismatches;
  }, [annotations, axisConvention]);
  const selectedConventionMismatch =
    selectedAnn?.geometry?.type === "box_3d" &&
    selectedAnn.geometry.convention_at_create &&
    selectedAnn.geometry.convention_at_create !== axisConvention
      ? selectedAnn.geometry.convention_at_create
      : null;
  const selectedLocked = !!selectedAnn?.is_locked;
  const selectedHidden = !!selectedAnn?.is_hidden;
  const selectedEditable = !readOnly && !selectedLocked && !fittingSavePending;
  const selectedPsrEditable = selectedEditable && !multiBoxSelected;
  const selectedPointMaskEditable = selectedEditable && !!selectedPointMask && !multiBoxSelected;

  useLayoutEffect(() => {
    return () => {
      fitRequestRef.current = null;
    };
  }, [
    taskId,
    effectiveTaskId,
    selectedId,
    readOnly,
    selectedLocked,
    multiBoxSelected,
    axisConvention,
    originalOwner,
  ]);

  const handleTransformPreview = useCallback((id: string, psr: BoxPsr) => {
    if (!writeAllowedRef.current) return;
    fitRequestRef.current = null;
    setForm(psrToForm(psr));
    setDraftPsr({ id, psr, source: "gizmo" });
  }, []);

  const handleTransformCommit = useCallback((id: string, psr: BoxPsr) => {
    if (!writeAllowedRef.current) return;
    fitRequestRef.current = null;
    setDraftPsr(null);
    setForm(psrToForm(psr));
    const ann = annotationsRef.current?.find((a) => a.id === id);
    const geometry = boxGeometryFromPsr(
      psr,
      geometryConvention(ann?.geometry, axisConventionRef.current),
    );
    if (ann?.geometry?.type === "box_3d") {
      void commitHistoryRef.current([
        {
          kind: "update",
          annotationId: id,
          before: { geometry: ann.geometry },
          after: { geometry },
        },
      ]);
    }
  }, []);

  const measurementScenePaths = useMemo<SceneMeasurementPath[]>(() => {
    const completed = completedMeasurements
      .filter((measurement) => measurement.visible)
      .map((measurement) => ({
        id: measurement.id,
        positions: measurement.anchors.map((anchor) => anchor.position),
        active: false,
      }));
    if (measurementDraft.length === 0) return completed;
    return [
      ...completed,
      {
        id: "measurement-draft",
        positions: measurementDraft.map((anchor) => anchor.position),
        active: true,
      },
    ];
  }, [completedMeasurements, measurementDraft]);

  const displayManifestRef = useRef(displayManifest);
  displayManifestRef.current = displayManifest;
  const activeTaskIdRef = useRef(taskId);
  activeTaskIdRef.current = taskId;

  const handleGeometryPainted = useCallback((paintedUrl: string, at: number) => {
    const currentManifest = displayManifestRef.current;
    emitPointCloudFrameDisplayed({
      at,
      reason: "geometry",
      taskId: currentManifest?.task_id ?? activeTaskIdRef.current ?? null,
      frameIndex: currentManifest?.frame_index ?? null,
      pointCloudContentId: extractOriginalContentId(paintedUrl, currentManifest?.original_identity),
      pointCloudUrl: paintedUrl,
    });
  }, []);

  const handleCameraImageDisplayed = useCallback(() => {
    const currentManifest = displayManifestRef.current;
    const pcUrl = currentManifest?.point_cloud_url ?? null;
    emitPointCloudFrameDisplayed({
      reason: "camera",
      taskId: currentManifest?.task_id ?? activeTaskIdRef.current ?? null,
      frameIndex: currentManifest?.frame_index ?? null,
      pointCloudContentId: extractOriginalContentId(pcUrl, currentManifest?.original_identity),
      pointCloudUrl: pcUrl,
    });
  }, []);

  const [transformMode, setTransformMode] = useState<ThreeDTransformMode>("translate");
  const handleSetTransformMode = useCallback((mode: ThreeDTransformMode) => {
    setTransformMode(mode);
    sceneRef.current?.setTransformMode(mode);
  }, []);

  const {
    stats,
    loadError,
    rendererError,
    isLoading: pointCloudLoading,
    loadedPointCloudUrl,
    rendererStatus,
    retryLoad,
  } = usePointCloudScene({
    renderSurface: dockLayout?.renderSurface,
    layoutKey: dockLayout?.layoutKey,
    getVisibleRegions: dockLayout?.getVisibleRegions,
    viewportRef,
    sceneRef,
    pcdDecimate: performanceConfig.pcdDecimate,
    rendererMode,
    pointSize,
    showGrid: workbenchPointcloud.showGrid,
    showAxisGizmo: workbenchPointcloud.showAxisGizmo,
    cameraDamping: workbenchPointcloud.cameraDamping,
    persistCameraView: workbenchPointcloud.persistCameraView,
    playbackActive,
    pointCloudUrl: displayManifest?.point_cloud_url ?? undefined,
    pointCloudTaskId: displayManifest?.task_id,
    pointCloudLodUrl:
      pointMasking ||
      selectedPointMask ||
      measuring ||
      colorizeOn ||
      depthOn ||
      baseColorMode !== "height"
        ? null
        : displayManifest?.point_cloud_lod_url,
    deferPointCloudDisplay: false,
    continuityKey: displayManifest?.scene_id ?? displayManifest?.task_id ?? taskId,
    axisConvention: displayManifest?.axis_convention ?? axisConvention,
    boxes: sceneBoxes,
    measurementPaths: measurementScenePaths,
    selectedId,
    selectedPsrEditable,
    pointcloudCamera,
    onWorkbenchLayoutChange,
    onViewModeChange: setPointCloudViewMode,
    onTransformPreview: handleTransformPreview,
    onTransformCommit: handleTransformCommit,
    onGeometryPainted: handleGeometryPainted,
    onTransformModeChange: setTransformMode,
  });

  const activePointCloudUrl = displayManifest?.point_cloud_url ?? null;
  const pointCloudReadyForTool =
    !!stats &&
    !pointCloudLoading &&
    !!activePointCloudUrl &&
    loadedPointCloudUrl === activePointCloudUrl &&
    displayManifest?.task_id === taskId;
  useEffect(() => {
    if (taskId && stats && !pointCloudLoading && loadedPointCloudUrl === activePointCloudUrl) {
      markWorkbenchPrimaryAssetReady(taskId);
    }
  }, [taskId, stats, pointCloudLoading, loadedPointCloudUrl, activePointCloudUrl]);

  useEffect(() => {
    if (readOnly) return;
    const onKey = (e: KeyboardEvent) => {
      if (isWorkbenchInteractionBlocked(e)) return;
      if (e.repeat) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      if (!e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.key.toLowerCase() === "o") {
        const ann = selectedAnnRef.current;
        if (ann?.geometry?.type === "box_3d" && ann.track_id) {
          e.preventDefault();
          e.stopPropagation();
          onOpenTrackWorkbench?.({
            view: "track",
            trackOperation: "mark_absent",
          });
        }
        return;
      }
      if (e.altKey || !e.shiftKey || (e.key !== "ArrowRight" && e.key !== "ArrowLeft")) return;
      e.preventDefault();
      e.stopPropagation();
      const dir = e.key === "ArrowRight" ? "next" : "prev";
      if (e.ctrlKey || e.metaKey) {
        void onCrossFramePropagateBatch(dir);
        return;
      }
      if (!selectedId) {
        pushToast({ msg: "请先选中一个 3D 框", kind: "" });
        return;
      }
      const selType = (selectedAnnRef.current?.geometry as { type?: string } | undefined)?.type;
      if (selType !== "box_3d") {
        pushToast({ msg: "跨帧延续仅支持 3D 框", kind: "" });
        return;
      }
      void onCrossFramePropagate(dir);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [
    readOnly,
    selectedId,
    onCrossFramePropagate,
    onCrossFramePropagateBatch,
    onOpenTrackWorkbench,
    pushToast,
  ]);

  const measurementDraftSummary = useMemo(
    () => summarizeMeasurement(measurementDraft),
    [measurementDraft],
  );
  const completeMeasurement = useCallback(() => {
    if (measurementDraft.length < 2) {
      pushToast({ msg: "至少选择两个点才能完成测量", kind: "" });
      return;
    }
    if (completedMeasurements.length >= MAX_MEASUREMENT_PATHS) {
      pushToast({ msg: `当前任务最多保留 ${MAX_MEASUREMENT_PATHS} 条测量`, kind: "" });
      return;
    }
    measurementIdRef.current += 1;
    setCompletedMeasurements((previous) => [
      ...previous,
      {
        id: `measurement-${measurementIdRef.current}`,
        anchors: measurementDraft,
        visible: true,
      },
    ]);
    setMeasurementDraft([]);
  }, [completedMeasurements.length, measurementDraft, pushToast]);
  const toggleMeasurementVisible = useCallback((measurementId: string) => {
    setCompletedMeasurements((previous) =>
      previous.map((measurement) =>
        measurement.id === measurementId
          ? { ...measurement, visible: !measurement.visible }
          : measurement,
      ),
    );
  }, []);
  const deleteMeasurement = useCallback((measurementId: string) => {
    setCompletedMeasurements((previous) =>
      previous.filter((measurement) => measurement.id !== measurementId),
    );
  }, []);

  useEffect(() => {
    boxCreationRevisionRef.current += 1;
    boxCreationInFlightRef.current = false;
    setBoxCreationSaving(false);
    setBoxCreationIssue(null);
    setSeedMode(false);
    setMeasurementDraft([]);
    setCompletedMeasurements([]);
    measurementIdRef.current = 0;
    setPointMaskPolygonPoints([]);
    setPointMaskCursor(null);
    setPointCloudViewMode("orbit");
  }, [taskId]);

  const previousThreeDToolRef = useRef(threeDTool);
  useEffect(() => {
    const previous = previousThreeDToolRef.current;
    previousThreeDToolRef.current = threeDTool;
    if (threeDTool === "box" && previous !== "box") {
      onSelectBox(null);
      setBoxCreationIssue(null);
    } else if (
      threeDTool === "point-mask" &&
      previous !== "point-mask" &&
      selectedAnn?.geometry?.type !== "point_mask_3d"
    ) {
      onSelectBox(null);
    } else if (threeDTool === "measure" && previous !== "measure") {
      onSelectBox(null);
    }
    if (previous === "measure" && threeDTool !== "measure") {
      setMeasurementDraft([]);
    }
  }, [threeDTool, selectedAnn?.geometry?.type, onSelectBox]);

  useEffect(() => {
    if (!readOnly && boxClasses.length > 0) return;
    if (threeDTool !== "box" && !seedMode) return;
    boxCreationRevisionRef.current += 1;
    boxCreationInFlightRef.current = false;
    setBoxCreationSaving(false);
    setBoxCreationIssue(null);
    setSeedMode(false);
    if (threeDTool === "box") onSetThreeDTool("select");
  }, [boxClasses.length, onSetThreeDTool, readOnly, seedMode, threeDTool]);

  useEffect(() => {
    if (canPlacePointMask) return;
    if (threeDTool !== "point-mask") return;
    setPointMaskPolygonPoints([]);
    setPointMaskCursor(null);
    onSetThreeDTool("select");
  }, [canPlacePointMask, onSetThreeDTool, threeDTool]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isWorkbenchInteractionBlocked(e)) return;
      if (e.ctrlKey || e.metaKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      if (e.key === "Enter" && measuring) {
        e.preventDefault();
        completeMeasurement();
      } else if (e.key === "Enter" && pointMaskPolygonMode) {
        e.preventDefault();
        finishPointMaskPolygonRef.current(e.altKey);
      } else if (e.key === "Escape" && measuring && measurementDraft.length > 0) {
        e.preventDefault();
        setMeasurementDraft([]);
      } else if (e.key === "Escape" && pointMaskPolygonPoints.length > 0) {
        e.preventDefault();
        setPointMaskPolygonPoints([]);
        setPointMaskCursor(null);
      } else if (e.key === "Escape") {
        if (threeDTool !== "select" || seedMode || boxCreationIssue) {
          e.preventDefault();
          setPointMaskPolygonPoints([]);
          setPointMaskCursor(null);
          setMeasurementDraft([]);
          setSeedMode(false);
          setBoxCreationIssue(null);
          onSetThreeDTool("select");
        }
      } else if (!e.altKey && (e.key === "v" || e.key === "V")) {
        setPointMaskPolygonPoints([]);
        setPointMaskCursor(null);
        setMeasurementDraft([]);
        setSeedMode(false);
        setBoxCreationIssue(null);
        onSetThreeDTool("select");
      } else if (!e.altKey && (e.key === "b" || e.key === "B") && canPlaceBox) {
        onSetThreeDTool("box");
      } else if (!e.altKey && (e.key === "p" || e.key === "P") && canPlacePointMask) {
        onSetThreeDTool("point-mask");
      } else if (!e.altKey && (e.key === "m" || e.key === "M")) {
        onSetThreeDTool("measure");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [
    boxCreationIssue,
    canPlaceBox,
    canPlacePointMask,
    completeMeasurement,
    measurementDraft.length,
    measuring,
    onSetThreeDTool,
    pointMaskPolygonMode,
    pointMaskPolygonPoints.length,
    seedMode,
    threeDTool,
  ]);

  useEffect(() => {
    setForm(selectedBox ? psrToForm(selectedBox) : null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId]);

  useEffect(() => {
    if (!history.busy || draftPsr) return;
    setForm(selectedBox ? psrToForm(selectedBox) : null);
  }, [draftPsr, history.busy, selectedBox]);

  const { schedulePatch, hasPendingPatch, hasInvalidDraft, isSaving, saveError } =
    usePsrPatchPipeline({
      form,
      selectedId,
      selectedAnn,
      axisConvention,
      updateAnnotation,
      history,
    });

  const handleField = useCallback(
    (k: PsrField, value: string) => {
      if (!writeAllowedRef.current) return;
      fitRequestRef.current = null;
      setForm((prev) => {
        if (!prev) return prev;
        const next = { ...prev, [k]: value };
        schedulePatch(next);
        return next;
      });
    },
    [schedulePatch],
  );

  const handleFieldBlur = useCallback(
    (k: PsrField) => {
      if (!writeAllowedRef.current || !selectedBox) return;
      setForm((prev) => {
        if (!prev) return prev;
        if (!isPsrFieldBad(k, prev[k])) return prev;
        const next = { ...prev, [k]: psrToForm(selectedBox)[k] };
        schedulePatch(next);
        return next;
      });
    },
    [schedulePatch, selectedBox],
  );

  const updateAnnotationWithHistory = useCallback(
    (annotationId: string, before: AnnotationUpdatePayload, after: AnnotationUpdatePayload) => {
      if (!writeAllowedRef.current) return;
      if (JSON.stringify(before) === JSON.stringify(after)) return;
      fitRequestRef.current = null;
      void commitHistory([{ kind: "update", annotationId, before, after }]);
    },
    [commitHistory],
  );

  const editableSelectedBoxAnnotations = useCallback(() => {
    const ids = selectedBoxIds.length > 0 ? selectedBoxIds : selectedId ? [selectedId] : [];
    return (annotationsRef.current ?? []).filter(
      (a) => ids.includes(a.id) && a.geometry?.type === "box_3d" && !a.is_locked,
    );
  }, [selectedBoxIds, selectedId]);

  const editableSelectedAnnotations = useCallback(
    () => selectDeletableThreeDAnnotations(annotationsRef.current ?? [], selectedIds, selectedId),
    [selectedIds, selectedId],
  );

  const handleDeleteSelected = useCallback(() => {
    if (readOnly) return;
    const targets = editableSelectedAnnotations();
    if (targets.length === 0) return;
    if (targets.some((annotation) => annotation.geometry?.type === "point_mask_3d")) {
      sceneRef.current?.highlightPointMask(null);
    }
    void commitHistory(targets.map((annotation) => ({ kind: "delete", annotation })));
    onSelectBox(null);
  }, [readOnly, editableSelectedAnnotations, commitHistory, onSelectBox]);

  const handleChangeClass = useCallback(
    (cls: string) => {
      if (readOnly || !cls) return;
      if (selectedPointMask && selectedId && selectedAnn && !selectedAnn.is_locked) {
        updateAnnotationWithHistory(
          selectedId,
          { class_name: selectedAnn.class_name },
          { class_name: cls },
        );
        return;
      }
      const targets = editableSelectedBoxAnnotations();
      const commands = targets
        .filter((ann) => ann.class_name !== cls)
        .map((ann) => ({
          kind: "update" as const,
          annotationId: ann.id,
          before: { class_name: ann.class_name },
          after: { class_name: cls },
        }));
      void commitHistory(commands);
    },
    [
      readOnly,
      selectedPointMask,
      selectedId,
      selectedAnn,
      updateAnnotationWithHistory,
      editableSelectedBoxAnnotations,
      commitHistory,
    ],
  );

  const handleChangeAttributes = useCallback(
    (next: Record<string, unknown>) => {
      if (!selectedId || !selectedAnn || readOnly || selectedAnn.is_locked || multiBoxSelected)
        return;
      updateAnnotationWithHistory(
        selectedId,
        { attributes: selectedAnn.attributes ?? {} },
        { attributes: next },
      );
    },
    [selectedId, selectedAnn, readOnly, multiBoxSelected, updateAnnotationWithHistory],
  );

  const handleResetRotation = useCallback(() => {
    if (!selectedId || !selectedBox) return;
    setForm((prev) => (prev ? { ...prev, yaw: "0", pitch: "0", roll: "0" } : prev));
    const geometry = boxGeometryFromPsr(
      {
        center: selectedBox.center,
        size: selectedBox.size,
        rotation: [0, 0, 0],
      },
      geometryConvention(selectedAnn?.geometry, axisConvention),
    );
    updateAnnotationWithHistory(
      selectedId,
      selectedAnn?.geometry?.type === "box_3d" ? { geometry: selectedAnn.geometry } : {},
      { geometry },
    );
  }, [selectedId, selectedBox, selectedAnn?.geometry, axisConvention, updateAnnotationWithHistory]);

  const handleFlipHeading = useCallback(() => {
    if (!selectedId || !selectedBox || !selectedPsrEditable) return;
    const nextPsr: Psr = {
      center: selectedBox.center,
      size: selectedBox.size,
      rotation: flipBoxHeading(selectedBox.rotation),
    };
    setForm(psrToForm(nextPsr));
    const geometry = boxGeometryFromPsr(
      nextPsr,
      geometryConvention(selectedAnn?.geometry, axisConvention),
    );
    updateAnnotationWithHistory(
      selectedId,
      selectedAnn?.geometry?.type === "box_3d" ? { geometry: selectedAnn.geometry } : {},
      { geometry },
    );
  }, [
    selectedId,
    selectedBox,
    selectedPsrEditable,
    selectedAnn?.geometry,
    axisConvention,
    updateAnnotationWithHistory,
  ]);

  const { busy: historyBusy, push: pushHistory } = history;
  const applyFit = useCallback(
    async (mode: CuboidFitMode | "yaw", cpuFit: (positions: Float32Array, psr: Psr) => Psr) => {
      const scene = sceneRef.current;
      if (
        !taskId ||
        !scene ||
        !selectedBox ||
        !selectedPsrEditable ||
        !pointCloudReadyForTool ||
        !writeAllowedRef.current ||
        selectedAnn?.geometry?.type !== "box_3d" ||
        selectedAnn.version === undefined ||
        draftPsr ||
        hasPendingPatch ||
        hasInvalidDraft ||
        isSaving ||
        historyBusy
      ) {
        return;
      }

      const { id, version, geometry: before } = selectedAnn;
      const sessionId = useAuthStore.getState().sessionId;
      const request = Symbol();
      fitRequestRef.current = request;
      const isCurrent = () =>
        fitRequestRef.current === request &&
        sceneRef.current === scene &&
        useAuthStore.getState().sessionId === sessionId;
      let saving = false;
      try {
        let next: Psr | undefined;
        if (mode !== "yaw" && (unifiedGpuEnabled || rendererMode === "webgpu")) {
          next = (await scene.fitCuboidLimitsAsync(selectedBox, mode))?.psr;
        } else {
          const positions = scene.getPointPositions();
          if (!positions) return;
          next = cpuFit(positions, selectedBox);
        }
        if (!next || !isCurrent() || !writeAllowedRef.current) return;
        const current = annotationsRef.current?.find((annotation) => annotation.id === id);
        if (current?.version !== version || current.geometry !== before || current.is_locked) {
          return;
        }
        const geometry = boxGeometryFromPsr(next, geometryConvention(before, axisConvention));
        if (JSON.stringify(before) === JSON.stringify(geometry)) return;
        saving = true;
        writeAllowedRef.current = false;
        setFittingSaveTasks((tasks) => new Set(tasks).add(taskId));
        const saved = await updateAnnotation.mutateAsync(
          { annotationId: id, payload: { geometry }, etag: `W/"${version}"` },
          { optimistic: false, queueOffline: false },
        );
        if (useAuthStore.getState().sessionId !== sessionId) return;
        pushHistory(
          {
            kind: "update",
            annotationId: id,
            before: { geometry: before },
            after: { geometry: saved.geometry },
          },
          taskId,
        );
        const liveVersion = annotationsRef.current?.find(
          (annotation) => annotation.id === id,
        )?.version;
        if (
          isCurrent() &&
          liveVersion !== undefined &&
          saved.version !== undefined &&
          liveVersion <= saved.version
        ) {
          setForm(psrToForm(next));
        }
      } catch {
        if (isCurrent()) pushToast({ msg: "自动贴合未保存，请检查标注后重试", kind: "warning" });
      } finally {
        if (saving) {
          setFittingSaveTasks((tasks) => {
            const remaining = new Set(tasks);
            remaining.delete(taskId);
            return remaining;
          });
        }
      }
    },
    [
      axisConvention,
      draftPsr,
      hasInvalidDraft,
      hasPendingPatch,
      historyBusy,
      isSaving,
      pointCloudReadyForTool,
      pushHistory,
      pushToast,
      rendererMode,
      selectedAnn,
      selectedBox,
      selectedPsrEditable,
      taskId,
      unifiedGpuEnabled,
      updateAnnotation,
    ],
  );

  const handleFitSize = useCallback(() => void applyFit("size", fitSize), [applyFit]);
  const handleFitBottom = useCallback(() => void applyFit("bottom", fitBottom), [applyFit]);
  const handleFitYaw = useCallback(() => void applyFit("yaw", fitYaw), [applyFit]);
  const handleFitDefault = useCallback(
    () => void applyFit("size_and_bottom", fitSizeAndBottom),
    [applyFit],
  );

  useEffect(() => {
    if (!selectedId || !selectedPsrEditable) return;
    const onKey = (e: KeyboardEvent) => {
      if (isWorkbenchInteractionBlocked(e)) return;
      if (e.ctrlKey || e.metaKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      const key = e.key.toLowerCase();
      if (key === "f" && e.shiftKey && !e.altKey) {
        e.preventDefault();
        handleFlipHeading();
        return;
      }
      if (key !== "q") return;
      e.preventDefault();
      if (e.shiftKey) handleFitSize();
      else if (e.altKey) handleFitBottom();
      else handleFitDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [
    selectedId,
    selectedPsrEditable,
    handleFitSize,
    handleFitBottom,
    handleFitDefault,
    handleFlipHeading,
  ]);

  useEffect(() => {
    if (readOnly || (selectedIds.length === 0 && !selectedId)) return;
    const onKey = (e: KeyboardEvent) => {
      if (isWorkbenchInteractionBlocked(e)) return;
      if (e.key !== "Delete" && e.key !== "Backspace") return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      if (editableSelectedAnnotations().length === 0) return;
      e.preventDefault();
      handleDeleteSelected();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [readOnly, selectedIds.length, selectedId, editableSelectedAnnotations, handleDeleteSelected]);

  const handleToggleLock = useCallback(() => {
    if (!writeAllowedRef.current) return;
    if (!selectedId) return;
    updateAnnotation.mutate({
      annotationId: selectedId,
      payload: { is_locked: !selectedLocked },
    });
  }, [selectedId, selectedLocked, updateAnnotation]);

  const handleToggleHidden = useCallback(() => {
    if (!writeAllowedRef.current) return;
    if (!selectedId) return;
    updateAnnotation.mutate({
      annotationId: selectedId,
      payload: { is_hidden: !selectedHidden },
    });
  }, [selectedId, selectedHidden, updateAnnotation]);

  const submitBoxCreation = useCallback(
    (payload: AnnotationPayload) => {
      if (!writeAllowedRef.current) return;
      if (boxCreationInFlightRef.current) return;
      const submittedTaskId = taskId;
      const revision = ++boxCreationRevisionRef.current;
      boxCreationInFlightRef.current = true;
      setBoxCreationIssue(null);
      setBoxCreationSaving(true);
      const inScene = Boolean(manifest?.scene_id);
      const effectiveScope = inScene ? temporalScope : undefined;
      const sticky = effectiveScope === "track" ? activeStickyTrack : null;
      const finalPayload: AnnotationPayload = {
        ...payload,
        ...(sticky ? { class_name: sticky.className, track_id: sticky.trackId } : {}),
        ...(effectiveScope ? { temporal_scope: effectiveScope } : {}),
      };
      createAnnotation.mutate(finalPayload, {
        onSuccess: (created) => {
          if (
            revision !== boxCreationRevisionRef.current ||
            submittedTaskId !== taskIdRef.current
          ) {
            return;
          }
          history.push({ kind: "create", annotationId: created.id, payload: finalPayload });
          onSelectBox(created.id);
        },
        onError: (err) => {
          if (revision !== boxCreationRevisionRef.current) return;
          const detailReason = err instanceof ApiError ? (err.reason ?? "") : "";
          setBoxCreationIssue(
            detailReason === "track_frame_absent"
              ? "该轨迹在当前帧已标记缺席，请先在轨迹操作中恢复后再建框"
              : detailReason === "track_duplicate_frame"
                ? "当前帧已存在该轨迹成员，请按 Esc 脱离轨迹后新建"
                : detailReason === "track_class_conflict"
                  ? "类别与粘附轨迹不一致，请按 Esc 脱离轨迹后新建"
                  : "保存失败，请重试",
          );
        },
        onSettled: () => {
          if (revision !== boxCreationRevisionRef.current) return;
          boxCreationInFlightRef.current = false;
          setBoxCreationSaving(false);
        },
      });
    },
    [
      activeStickyTrack,
      createAnnotation,
      history,
      manifest?.scene_id,
      onSelectBox,
      taskId,
      temporalScope,
    ],
  );

  const handlePlace = useCallback(
    (clientX: number, clientY: number) => {
      const scene = sceneRef.current;
      if (!scene || !boxPlaceClass || boxCreationInFlightRef.current) return;
      const ground = scene.placeOnGround(clientX, clientY);
      if (!ground) {
        setBoxCreationIssue("未找到可放置位置，请换个位置重试");
        return;
      }
      const [l, w, h] = activeClassBoxSize;
      const geometry = boxGeometryFromPsr(
        {
          center: [ground[0], ground[1], ground[2] + h / 2],
          size: [l, w, h],
          rotation: [0, 0, 0],
        },
        axisConvention,
      );
      const payload: AnnotationPayload = {
        annotation_type: "box_3d",
        tool_unit_id: LIDAR_TOOL_UNIT,
        class_name: boxPlaceClass,
        geometry,
      };
      submitBoxCreation(payload);
    },
    [activeClassBoxSize, axisConvention, boxPlaceClass, submitBoxCreation],
  );

  const handleBoxSelect = useCallback(
    (a: { x: number; y: number }, b: { x: number; y: number }) => {
      const scene = sceneRef.current;
      if (!scene || !boxPlaceClass || boxCreationInFlightRef.current) return;
      const selected = scene.selectPointsInScreenRect(a.x, a.y, b.x, b.y);
      if (!selected) {
        setBoxCreationIssue("框内无点，请调整范围后重试");
        return;
      }
      const psr = psrFromPoints(selected);
      const geometry = boxGeometryFromPsr(psr, axisConvention);
      const payload: AnnotationPayload = {
        annotation_type: "box_3d",
        tool_unit_id: LIDAR_TOOL_UNIT,
        class_name: boxPlaceClass,
        geometry,
      };
      submitBoxCreation(payload);
    },
    [boxPlaceClass, axisConvention, submitBoxCreation],
  );

  const handleSeedBox = useCallback(
    (rect: SeedRect, calibration: SensorCalibration) => {
      const scene = sceneRef.current;
      if (!scene || !boxPlaceClass || boxCreationInFlightRef.current) return;
      const positions = scene.getPointPositions();
      if (!positions) {
        setBoxCreationIssue("点云尚未就绪，请稍后重试");
        return;
      }
      let psr = fitCameraSeedBox(positions, rect, calibration);
      if (!psr) {
        const ray = centralRay(rect, calibration);
        const center: [number, number, number] = [
          ray.origin[0] + ray.direction[0] * SEED_FALLBACK_RANGE_M,
          ray.origin[1] + ray.direction[1] * SEED_FALLBACK_RANGE_M,
          ray.origin[2] + ray.direction[2] * SEED_FALLBACK_RANGE_M,
        ];
        psr = { center, size: activeClassBoxSize, rotation: [0, 0, 0] };
        pushToast({ msg: "视锥内缺少足够连续的点云回波，已按默认尺寸放置，请微调", kind: "" });
      }
      const geometry = boxGeometryFromPsr(psr, axisConvention);
      const payload: AnnotationPayload = {
        annotation_type: "box_3d",
        tool_unit_id: LIDAR_TOOL_UNIT,
        class_name: boxPlaceClass,
        geometry,
      };
      submitBoxCreation(payload);
    },
    [activeClassBoxSize, boxPlaceClass, axisConvention, pushToast, submitBoxCreation],
  );

  const applyPointMaskSelection = useCallback(
    (selected: PointMaskSelection | null, subtract: boolean) => {
      if (!writeAllowedRef.current || !pointCloudReadyForTool) return;
      if (!selected || selected.pointIndices.length === 0) return;
      const scene = sceneRef.current;
      const otherMasks = pointMasks.map((ann) => ({
        id: ann.id,
        indices:
          ann.geometry?.type === "point_mask_3d"
            ? (ann.geometry as PointMaskGeometry).point_indices
            : [],
        editable: !ann.is_locked,
      }));
      if (selectedPointMaskEditable && selectedId && selectedPointMask) {
        const resolved = resolvePointMaskDrawConflict({
          pickedIndices: selected.pointIndices,
          targetMaskId: selectedId,
          targetIndices: selectedPointMask.point_indices,
          otherMasks,
          mode: pointMaskDrawMode,
          subtract,
        });
        const geometry: PointMaskGeometry = {
          ...selectedPointMask,
          point_indices: resolved.nextTargetIndices,
        };
        scene?.highlightPointMask(resolved.nextTargetIndices);
        const commands: Array<{
          kind: "update";
          annotationId: string;
          before: AnnotationUpdatePayload;
          after: AnnotationUpdatePayload;
        }> = [
          {
            kind: "update",
            annotationId: selectedId,
            before: { geometry: selectedPointMask },
            after: { geometry },
          },
        ];
        for (const other of resolved.updatedOtherMasks) {
          const otherAnn = pointMasks.find((a) => a.id === other.id);
          if (!otherAnn || otherAnn.geometry?.type !== "point_mask_3d") continue;
          const prevGeom = otherAnn.geometry as PointMaskGeometry;
          commands.push({
            kind: "update",
            annotationId: other.id,
            before: { geometry: prevGeom },
            after: { geometry: { ...prevGeom, point_indices: other.nextIndices } },
          });
        }
        void history.commit(commands);
        return;
      }
      if (!pointMaskPlaceClass || subtract) return;
      const resolved = resolvePointMaskDrawConflict({
        pickedIndices: selected.pointIndices,
        targetMaskId: null,
        targetIndices: [],
        otherMasks,
        mode: pointMaskDrawMode,
        subtract: false,
      });
      if (resolved.nextTargetIndices.length === 0) {
        pushToast({ msg: "选区内无符合保护条件的未标注点云", kind: "" });
        return;
      }
      const geometry: PointMaskGeometry = {
        type: "point_mask_3d",
        point_indices: resolved.nextTargetIndices,
        convention_at_create: axisConvention,
        decimate_stride: selected.decimateStride,
        source_point_count: selected.sourcePointCount,
      };
      const payload = {
        annotation_type: "point_mask_3d" as const,
        tool_unit_id: POINT_MASK_TOOL_UNIT,
        class_name: pointMaskPlaceClass,
        geometry,
      };
      createAnnotation.mutate(payload, {
        onSuccess: (created) => {
          history.push({ kind: "create", annotationId: created.id, payload });
          if (resolved.updatedOtherMasks.length > 0) {
            const otherCmds = resolved.updatedOtherMasks
              .map((other) => {
                const otherAnn = pointMasks.find((a) => a.id === other.id);
                if (!otherAnn || otherAnn.geometry?.type !== "point_mask_3d") return null;
                const prevGeom = otherAnn.geometry as PointMaskGeometry;
                return {
                  kind: "update" as const,
                  annotationId: other.id,
                  before: { geometry: prevGeom },
                  after: { geometry: { ...prevGeom, point_indices: other.nextIndices } },
                };
              })
              .filter((cmd): cmd is NonNullable<typeof cmd> => cmd !== null);
            if (otherCmds.length > 0) void history.commit(otherCmds);
          }
          onSelectBox(created.id);
        },
      });
      onSetThreeDTool("select");
    },
    [
      pointCloudReadyForTool,
      selectedPointMaskEditable,
      selectedId,
      selectedPointMask,
      pointMasks,
      pointMaskDrawMode,
      pointMaskPlaceClass,
      axisConvention,
      createAnnotation,
      history,
      onSelectBox,
      onSetThreeDTool,
      pushToast,
    ],
  );

  const handlePointMaskRectSelect = useCallback(
    (a: ScreenPoint, b: ScreenPoint, subtract: boolean) => {
      const scene = sceneRef.current;
      if (!scene) return;
      applyPointMaskSelection(
        scene.selectPointMaskInScreenRect(a.x, a.y, b.x, b.y, pointMaskDepthGate),
        subtract,
      );
    },
    [applyPointMaskSelection, pointMaskDepthGate],
  );

  const handlePointMaskPolygonSelect = useCallback(
    (polygon: readonly ScreenPoint[], subtract: boolean) => {
      const scene = sceneRef.current;
      if (!scene || polygon.length < 3) return;
      applyPointMaskSelection(
        scene.selectPointMaskInScreenPolygon(polygon, pointMaskDepthGate),
        subtract,
      );
    },
    [applyPointMaskSelection, pointMaskDepthGate],
  );

  const applyPointMaskSelectionRef = useRef(applyPointMaskSelection);
  applyPointMaskSelectionRef.current = applyPointMaskSelection;
  const brushStrokeRef = useRef<{
    stroke: PointMaskBrushStroke;
    isCurrent: () => boolean;
    last: ScreenPoint;
  } | null>(null);

  const finishPointMaskPolygon = useCallback(
    (subtract: boolean) => {
      if (pointMaskPolygonPoints.length < 3) return;
      handlePointMaskPolygonSelect(pointMaskPolygonPoints, subtract);
      setPointMaskPolygonPoints([]);
      setPointMaskCursor(null);
    },
    [handlePointMaskPolygonSelect, pointMaskPolygonPoints],
  );
  finishPointMaskPolygonRef.current = finishPointMaskPolygon;

  const createPastedBox = useCallback(
    (clip: ClipboardBox3D) => {
      if (readOnly) return;
      pasteCountRef.current += 1;
      const offset = 2 * pasteCountRef.current;
      const payload = pasteOffsetPayload(clip, [offset, offset, 0]);
      createAnnotation.mutate(payload, {
        onSuccess: (created) => {
          history.push({ kind: "create", annotationId: created.id, payload });
          onSelectBox(created.id);
        },
      });
    },
    [readOnly, createAnnotation, history, onSelectBox],
  );

  const copySelected = useCallback(() => {
    const clip = serializeBox3D(selectedAnn);
    if (!clip) return;
    clipboardRef.current = clip;
    pasteCountRef.current = 0;
  }, [selectedAnn]);

  const pasteClipboard = useCallback(() => {
    if (!clipboardRef.current) return;
    createPastedBox(clipboardRef.current);
  }, [createPastedBox]);

  const duplicateSelected = useCallback(() => {
    const clip = serializeBox3D(selectedAnn);
    if (!clip) return;
    clipboardRef.current = clip;
    pasteCountRef.current = 0;
    createPastedBox(clip);
  }, [selectedAnn, createPastedBox]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isWorkbenchInteractionBlocked(e)) return;
      if (!(e.ctrlKey || e.metaKey)) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      const key = e.key.toLowerCase();
      if (!["z", "y", "c", "v", "d"].includes(key)) return;
      if (key !== "c" && !writeAllowedRef.current) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (key === "z" && !e.shiftKey) {
        fitRequestRef.current = null;
        void history.undo();
      } else if (key === "y" || (key === "z" && e.shiftKey)) {
        fitRequestRef.current = null;
        void history.redo();
      } else if (key === "c") {
        copySelected();
      } else if (key === "v") {
        pasteClipboard();
      } else if (key === "d") {
        duplicateSelected();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [history, copySelected, pasteClipboard, duplicateSelected]);

  const pointerDownRef = useRef<{ x: number; y: number } | null>(null);
  const selectionBeforeDoubleClickRef = useRef<string[]>([]);
  const DRAG_CLICK_TOL = 4;
  const boxSelectStartRef = useRef<{ x: number; y: number } | null>(null);
  const lassoPointsRef = useRef<ScreenPoint[]>([]);
  const [isBoxSelecting, setIsBoxSelecting] = useState(false);
  const [previewRect, setPreviewRect] = useState<{
    l: number;
    t: number;
    w: number;
    h: number;
  } | null>(null);
  const [previewPath, setPreviewPath] = useState<ScreenPoint[]>([]);
  const cancelSelectionDrag = useCallback(() => {
    boxSelectStartRef.current = null;
    sceneRef.current?.setBoxSelecting(false);
    setIsBoxSelecting(false);
    setPreviewRect(null);
    setPreviewPath([]);
    lassoPointsRef.current = [];
    brushStrokeRef.current?.stroke.cancel();
    brushStrokeRef.current = null;
  }, []);
  useLayoutEffect(() => {
    return () => {
      if (brushStrokeRef.current) cancelSelectionDrag();
    };
  }, [
    cancelSelectionDrag,
    originalOwner,
    taskId,
    selectedId,
    selectedAnn?.version,
    selectedPointMask,
    selectedPointMaskEditable,
    pointMaskPlaceClass,
    pointMasking,
    pointMaskSelectMode,
    pointMaskDrawMode,
    pointMaskDepthGate,
    pointMaskBrushRadiusPx,
    pointCloudReadyForTool,
    rendererStatus,
    stats,
  ]);

  const handleViewportMouseDown = (e: React.MouseEvent) => {
    if (e.target !== viewportRef.current && !(e.target instanceof HTMLCanvasElement)) return;
    pointerDownRef.current = { x: e.clientX, y: e.clientY };
    if (e.button === 1) {
      if (selectedBox) {
        sceneRef.current?.setOrbitPivot(selectedBox.center);
      }
      return;
    }
    if (e.button === 0 && sceneRef.current?.hitTestAxisGizmo(e.clientX, e.clientY)) {
      return;
    }
    if (e.button === 0 && e.detail === 1 && threeDTool === "select") {
      selectionBeforeDoubleClickRef.current = [...selectedIds];
    }
    if (e.button === 0 && placing && boxCreationSaving) {
      e.preventDefault();
      return;
    }
    if (e.button === 0 && (placing || pointMaskDragMode)) {
      if (pointMasking && (!pointCloudReadyForTool || !writeAllowedRef.current)) return;
      if (pointMasking && pointMaskSelectMode === "brush") {
        const scene = sceneRef.current;
        const generation = scene?.getPointMaskSourceGeneration();
        if (!scene || generation == null || brushStrokeRef.current) return;
        const isCurrent = () =>
          sceneRef.current === scene &&
          scene.getPointMaskSourceGeneration() === generation &&
          originalOwner === originalOwnerKey();
        const stroke = new PointMaskBrushStroke({
          subtract: e.altKey,
          initialIndices: selectedPointMask?.point_indices ?? null,
          sample: (x, y, signal) =>
            isCurrent()
              ? scene.selectPointMaskInScreenDiscAsync(
                  x,
                  y,
                  pointMaskBrushRadiusPx,
                  pointMaskDepthGate,
                  signal,
                )
              : Promise.resolve(null),
          onPreview: (indices) => {
            if (isCurrent()) scene.highlightPointMask(indices);
          },
        });
        brushStrokeRef.current = { stroke, isCurrent, last: { x: e.clientX, y: e.clientY } };
        stroke.append(e.clientX, e.clientY);
      } else {
        lassoPointsRef.current =
          pointMaskSelectMode === "lasso" ? [{ x: e.clientX, y: e.clientY }] : [];
      }
      if (placing) setBoxCreationIssue(null);
      sceneRef.current?.setBoxSelecting(true);
      boxSelectStartRef.current = { x: e.clientX, y: e.clientY };
      setIsBoxSelecting(true);
    }
  };

  useEffect(() => {
    if (!isBoxSelecting) return;
    const onMove = (e: MouseEvent) => {
      const start = boxSelectStartRef.current;
      const wrap = viewportRef.current;
      if (!start || !wrap) return;
      const r = wrap.getBoundingClientRect();
      if (pointMasking && pointMaskSelectMode === "brush") {
        setPointMaskCursor({ x: e.clientX - r.left, y: e.clientY - r.top });
        const active = brushStrokeRef.current;
        if (active) {
          const { x, y } = active.last;
          const dx = e.clientX - x;
          const dy = e.clientY - y;
          const distance = Math.hypot(dx, dy);
          const spacing = Math.max(4, pointMaskBrushRadiusPx * 0.5);
          if (distance >= spacing) {
            const steps = Math.ceil(distance / spacing);
            for (let step = 1; step <= steps; step += 1) {
              active.stroke.append(x + (dx * step) / steps, y + (dy * step) / steps);
            }
            active.last = { x: e.clientX, y: e.clientY };
          }
        }
        return;
      }
      if (pointMasking && pointMaskSelectMode === "lasso") {
        const points = lassoPointsRef.current;
        const last = points[points.length - 1] ?? start;
        if (Math.hypot(e.clientX - last.x, e.clientY - last.y) >= 3) {
          points.push({ x: e.clientX, y: e.clientY });
          setPreviewPath(points.map((p) => ({ x: p.x - r.left, y: p.y - r.top })));
        }
        return;
      }
      setPreviewRect({
        l: Math.min(start.x, e.clientX) - r.left,
        t: Math.min(start.y, e.clientY) - r.top,
        w: Math.abs(e.clientX - start.x),
        h: Math.abs(e.clientY - start.y),
      });
    };
    const onUp = (e: MouseEvent) => {
      const start = boxSelectStartRef.current;
      if (e.button !== 0 || !start) return;
      const active = brushStrokeRef.current;
      if (active) {
        boxSelectStartRef.current = null;
        if (active.last.x !== e.clientX || active.last.y !== e.clientY) {
          active.stroke.append(e.clientX, e.clientY);
        }
        void active.stroke.finish().then(
          (selection) => {
            if (brushStrokeRef.current !== active) return;
            cancelSelectionDrag();
            if (active.isCurrent()) {
              applyPointMaskSelectionRef.current(selection, active.stroke.subtract);
            }
          },
          () => {
            if (brushStrokeRef.current !== active) return;
            cancelSelectionDrag();
            if (active.isCurrent()) pushToast({ msg: "未能选取笔刷范围，请重试", kind: "warning" });
          },
        );
        return;
      }
      const lassoPoints = lassoPointsRef.current;
      cancelSelectionDrag();
      const dist = Math.hypot(e.clientX - start.x, e.clientY - start.y);
      if (dist <= DRAG_CLICK_TOL) {
        if (placing) handlePlace(e.clientX, e.clientY);
      } else if (placing) {
        handleBoxSelect(start, { x: e.clientX, y: e.clientY });
      } else if (pointMasking && pointMaskSelectMode === "lasso") {
        handlePointMaskPolygonSelect(lassoPoints, e.altKey);
      } else if (pointMasking) {
        handlePointMaskRectSelect(start, { x: e.clientX, y: e.clientY }, e.altKey);
      }
    };
    const onCancelKey = (e: KeyboardEvent) => {
      if (isWorkbenchInteractionBlocked(e)) return;
      if (e.key === "Escape") cancelSelectionDrag();
    };
    const onContextMenu = (e: MouseEvent) => {
      e.preventDefault();
      cancelSelectionDrag();
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    window.addEventListener("keydown", onCancelKey);
    window.addEventListener("contextmenu", onContextMenu);
    window.addEventListener("blur", cancelSelectionDrag);
    window.addEventListener("pointercancel", cancelSelectionDrag);
    return () => {
      window.removeEventListener("pointercancel", cancelSelectionDrag);
      window.removeEventListener("blur", cancelSelectionDrag);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      window.removeEventListener("keydown", onCancelKey);
      window.removeEventListener("contextmenu", onContextMenu);
    };
  }, [
    isBoxSelecting,
    placing,
    pointMasking,
    pointMaskSelectMode,
    handlePlace,
    handleBoxSelect,
    handlePointMaskRectSelect,
    handlePointMaskPolygonSelect,
    pointMaskBrushRadiusPx,
    cancelSelectionDrag,
    pushToast,
  ]);

  const handleViewportMouseMove = (e: React.MouseEvent) => {
    if (
      (!pointMaskPolygonMode || pointMaskPolygonPoints.length === 0) &&
      !(pointMasking && pointMaskSelectMode === "brush")
    ) {
      return;
    }
    const r = viewportRef.current?.getBoundingClientRect();
    if (!r) return;
    setPointMaskCursor({ x: e.clientX - r.left, y: e.clientY - r.top });
  };

  const handleViewportDoubleClick = (e: React.MouseEvent) => {
    if (pointMaskPolygonMode) {
      e.preventDefault();
      finishPointMaskPolygon(e.altKey);
      return;
    }
    if (pointMasking) {
      e.preventDefault();
      const grown = sceneRef.current?.regionGrowPointMaskAt(e.clientX, e.clientY, {
        radiusM: regionGrowRadiusM,
      });
      if (grown) {
        applyPointMaskSelection(grown, e.altKey);
      } else {
        pushToast({ msg: "未命中可生长的非地面点云", kind: "" });
      }
      return;
    }
    const scene = sceneRef.current;
    if (
      threeDTool !== "select" ||
      drawingSelection ||
      isBoxSelecting ||
      !scene ||
      scene.isTransformDragging()
    ) {
      return;
    }
    const hitId = scene.pickBox(e.clientX, e.clientY);
    if (!hitId) {
      const previous = selectionBeforeDoubleClickRef.current;
      if (previous.length > 0) {
        onSelectBox(previous[0]);
        for (const id of previous.slice(1)) onSelectBox(id, { shift: true });
      }
      return;
    }
    e.preventDefault();
    onSelectBox(hitId);
    scene.focusBox(hitId);
  };

  const handleViewportClick = (e: React.MouseEvent) => {
    const downCheck = pointerDownRef.current;
    if (
      !downCheck ||
      Math.hypot(e.clientX - downCheck.x, e.clientY - downCheck.y) <= DRAG_CLICK_TOL
    ) {
      const axisView = sceneRef.current?.hitTestAxisGizmo(e.clientX, e.clientY);
      if (axisView) {
        pointerDownRef.current = null;
        sceneRef.current?.setStandardView(axisView);
        return;
      }
    }
    if (playbackActive) {
      const down = pointerDownRef.current;
      pointerDownRef.current = null;
      if (!down || Math.hypot(e.clientX - down.x, e.clientY - down.y) <= DRAG_CLICK_TOL) {
        onPlaybackActiveChange?.(false);
      }
      return;
    }
    if (measuring) {
      if (
        (e.target !== viewportRef.current && !(e.target instanceof HTMLCanvasElement)) ||
        e.detail !== 1
      )
        return;
      if (sceneRef.current?.shouldIgnoreClick()) return;
      const down = pointerDownRef.current;
      pointerDownRef.current = null;
      if (down && Math.hypot(e.clientX - down.x, e.clientY - down.y) > DRAG_CLICK_TOL) return;
      if (completedMeasurements.length >= MAX_MEASUREMENT_PATHS) {
        pushToast({ msg: `当前任务最多保留 ${MAX_MEASUREMENT_PATHS} 条测量`, kind: "" });
        return;
      }
      if (measurementDraft.length >= MAX_MEASUREMENT_ANCHORS) {
        pushToast({ msg: `单条测量最多包含 ${MAX_MEASUREMENT_ANCHORS} 个锚点`, kind: "" });
        return;
      }
      const hit = sceneRef.current?.pickPoint(e.clientX, e.clientY) ?? null;
      if (!hit || hit.pointIndex === null || !pointCloudReadyForTool) {
        pushToast({ msg: "未命中点云，请放大后重试", kind: "" });
        return;
      }
      if (measurementDraft[measurementDraft.length - 1]?.pointIndex === hit.pointIndex) {
        pushToast({ msg: "该点已经是当前路径的最后一个锚点", kind: "" });
        return;
      }
      const anchor = { pointIndex: hit.pointIndex, position: hit.position };
      setMeasurementDraft((previous) => [...previous, anchor]);
      return;
    }
    if (pointMaskPolygonMode) {
      const down = pointerDownRef.current;
      pointerDownRef.current = null;
      if (down && Math.hypot(e.clientX - down.x, e.clientY - down.y) > DRAG_CLICK_TOL) return;
      setPointMaskPolygonPoints((prev) => [...prev, { x: e.clientX, y: e.clientY }]);
      return;
    }
    if (sceneRef.current?.shouldIgnoreClick()) return;
    if (drawingSelection) {
      pointerDownRef.current = null;
      return;
    }
    const down = pointerDownRef.current;
    pointerDownRef.current = null;
    if (down && Math.hypot(e.clientX - down.x, e.clientY - down.y) > DRAG_CLICK_TOL) return;
    onSelectBox(sceneRef.current?.pickBox(e.clientX, e.clientY) ?? null, { shift: e.shiftKey });
  };

  const contextMenu = useCanvasContextMenu();
  const [ctxTargetId, setCtxTargetId] = useState<string | null>(null);
  const [classPickerAnchor, setClassPickerAnchor] = useState<{ left: number; top: number } | null>(
    null,
  );
  const [framePicker, setFramePicker] = useState<{
    mode: FramePickerMode;
    anchor: { left: number; top: number };
  } | null>(null);

  const closeContextMenu = () => {
    contextMenu.close();
    setCtxTargetId(null);
  };
  const keyboardMenuAvailable = !measuring && !drawingSelection && !isBoxSelecting;
  const handleContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    if (measuring) {
      pointerDownRef.current = null;
      closeContextMenu();
      return;
    }
    const down = pointerDownRef.current;
    pointerDownRef.current = null;
    if (down && Math.hypot(e.clientX - down.x, e.clientY - down.y) > DRAG_CLICK_TOL) {
      closeContextMenu();
      return;
    }
    if (drawingSelection || isBoxSelecting) {
      closeContextMenu();
      return;
    }
    const hitId = sceneRef.current?.pickBox(e.clientX, e.clientY) ?? null;
    setCtxTargetId(hitId);
    if (hitId && !selectedIdSet.has(hitId)) onSelectBox(hitId);
    contextMenu.openAt(e.clientX, e.clientY);
  };
  const contextMenuItems = useMemo(() => {
    if (!contextMenu.open) return [];
    const canPropagate = !!manifest?.scene_id;
    const hasClipboard = clipboardRef.current != null;
    if (ctxTargetId) {
      const ann = (annotations ?? []).find((a) => a.id === ctxTargetId);
      return buildThreeDBoxContextMenuItems({
        readOnly,
        locked: !!ann?.is_locked,
        hidden: !!ann?.is_hidden,
        hasClipboard,
        canPropagate,
        canInterpolate: ann?.track_id != null,
        onPropagateNext: () => onCrossFramePropagate("next"),
        onPropagatePrev: () => onCrossFramePropagate("prev"),
        onPropagateToFrame: () =>
          setFramePicker({
            mode: "propagate",
            anchor: { left: contextMenu.x, top: contextMenu.y },
          }),
        onInterpolate: () =>
          setFramePicker({
            mode: "interpolate",
            anchor: { left: contextMenu.x, top: contextMenu.y },
          }),
        onRemoveAfterFrame: () =>
          onOpenTrackWorkbench?.({
            view: "track",
            trackOperation: "terminate",
          }),
        onChangeClass: () => setClassPickerAnchor({ left: contextMenu.x, top: contextMenu.y }),
        onFlipHeading: handleFlipHeading,
        onToggleLock: handleToggleLock,
        onToggleHidden: handleToggleHidden,
        onCopy: copySelected,
        onPaste: pasteClipboard,
        onDelete: handleDeleteSelected,
      });
    }
    return buildThreeDEmptyContextMenuItems({
      readOnly,
      hasClipboard,
      canPropagate,
      onPropagateBatchNext: () => onCrossFramePropagateBatch("next"),
      onPropagateBatchPrev: () => onCrossFramePropagateBatch("prev"),
      onPaste: pasteClipboard,
    });
  }, [
    contextMenu.open,
    contextMenu.x,
    contextMenu.y,
    ctxTargetId,
    manifest?.scene_id,
    annotations,
    readOnly,
    onCrossFramePropagate,
    onCrossFramePropagateBatch,
    onOpenTrackWorkbench,
    handleToggleLock,
    handleToggleHidden,
    handleFlipHeading,
    copySelected,
    pasteClipboard,
    handleDeleteSelected,
  ]);

  const handleResetView = useCallback(() => {
    sceneRef.current?.resetView();
    setPointCloudViewMode("orbit");
  }, []);
  const handleBevView = useCallback(() => {
    sceneRef.current?.toggleBevView();
    setPointCloudViewMode(sceneRef.current?.getViewState().mode ?? "bev");
  }, []);

  const cameras = useMemo(() => {
    const raw = displayManifest?.cameras ?? [];
    return raw.map((c) =>
      c.calibration
        ? {
            ...c,
            calibration: {
              ...c.calibration,
              extrinsic: applyConventionToExtrinsic(
                c.calibration.extrinsic,
                axisConvention,
              ) as SensorCalibration["extrinsic"],
            },
          }
        : c,
    );
  }, [displayManifest?.cameras, axisConvention]);
  const cameraGroups = useMemo(() => {
    const groups = new Map<Anchor, typeof cameras>();
    for (const cam of cameras) {
      const anchor = cameraAnchor(cam.calibration, cam.role || cam.name);
      const arr = groups.get(anchor) ?? [];
      arr.push(cam);
      groups.set(anchor, arr);
    }
    return [...groups.entries()].map(
      ([anchor, cams]) =>
        [
          anchor,
          [...cams].sort((a, b) => (a.role || a.name).localeCompare(b.role || b.name)),
        ] as const,
    );
  }, [cameras]);
  const enlargedIndex = useMemo(
    () => cameras.findIndex((c) => c.role === enlargedRole),
    [cameras, enlargedRole],
  );
  const enlargedCam = useMemo(
    () => (enlargedIndex >= 0 ? cameras[enlargedIndex] : null),
    [cameras, enlargedIndex],
  );
  const enlargedCalibrationSource = useMemo(
    () => manifest?.cameras.find((camera) => camera.role === enlargedRole) ?? null,
    [enlargedRole, manifest?.cameras],
  );
  const enlargedCameraMember = useMemo(
    () =>
      cameraMembers.data?.items.find(
        (member) => member.is_active && member.camera_role === enlargedCam?.role,
      ) ?? null,
    [cameraMembers.data?.items, enlargedCam?.role],
  );
  useEffect(() => {
    setManualBboxMode(false);
  }, [enlargedCam?.role, selectedAnn?.scene_track_id, readOnly]);

  const handleManualBboxCommit = useCallback(
    async (bbox: { x: number; y: number; w: number; h: number }) => {
      if (!writeAllowedRef.current) return;
      if (
        !taskId ||
        !selectedAnn?.scene_track_id ||
        !enlargedCam?.calibration ||
        !enlargedCam.calibration_revision ||
        !enlargedCam.calibration_digest ||
        !cameraMembers.data?.track_revision
      ) {
        pushToast({ msg: "2D 成员上下文尚未就绪，请稍后重试", kind: "warning" });
        return;
      }
      try {
        if (enlargedCameraMember) {
          await cameraMembers.update.mutateAsync({
            memberId: enlargedCameraMember.id,
            payload: {
              bbox,
              expected_version: enlargedCameraMember.version,
              expected_track_revision: cameraMembers.data.track_revision,
              expected_calibration_revision: enlargedCam.calibration_revision,
              expected_calibration_digest: enlargedCam.calibration_digest,
            },
          });
        } else {
          await cameraMembers.create.mutateAsync({
            source_annotation_id: selectedAnn.id,
            camera_role: enlargedCam.role,
            bbox,
            visibility: "visible",
            expected_track_revision: cameraMembers.data.track_revision,
            expected_calibration_revision: enlargedCam.calibration_revision,
            expected_calibration_digest: enlargedCam.calibration_digest,
          });
        }
        setManualBboxMode(false);
        pushToast({
          msg: enlargedCameraMember ? "2D 成员已更新" : "2D 成员已创建",
          kind: "success",
        });
      } catch (error) {
        await cameraMembers.query.refetch();
        pushToast({
          msg: "2D 成员保存失败",
          sub: error instanceof Error ? error.message : "数据或标定已变化，请重试",
          kind: "error",
        });
      }
    },
    [cameraMembers, enlargedCam, enlargedCameraMember, pushToast, selectedAnn, taskId],
  );

  const handleManualVisibilityChange = useCallback(
    async (visibility: "visible" | "occluded" | "truncated" | "unknown") => {
      if (!writeAllowedRef.current) return;
      if (
        !enlargedCameraMember ||
        !enlargedCam?.calibration_revision ||
        !enlargedCam.calibration_digest ||
        !cameraMembers.data?.track_revision
      )
        return;
      try {
        await cameraMembers.update.mutateAsync({
          memberId: enlargedCameraMember.id,
          payload: {
            visibility,
            expected_version: enlargedCameraMember.version,
            expected_track_revision: cameraMembers.data.track_revision,
            expected_calibration_revision: enlargedCam.calibration_revision,
            expected_calibration_digest: enlargedCam.calibration_digest,
          },
        });
      } catch (error) {
        await cameraMembers.query.refetch();
        pushToast({
          msg: "可见性更新失败",
          sub: error instanceof Error ? error.message : "数据已变化，请重试",
          kind: "error",
        });
      }
    },
    [cameraMembers, enlargedCam, enlargedCameraMember, pushToast],
  );

  const handleDeleteManualBbox = useCallback(async () => {
    if (!writeAllowedRef.current) return;
    if (!enlargedCameraMember || !cameraMembers.data?.track_revision) return;
    const confirmed = await confirmDialog({
      tone: "danger",
      title: `删除 ${enlargedCam?.name ?? "当前相机"} 的 2D 成员？`,
      confirmLabel: "删除",
    });
    if (!confirmed) return;
    if (!writeAllowedRef.current) return;
    if (!enlargedCameraMember || !cameraMembers.data?.track_revision) return;
    try {
      await cameraMembers.remove.mutateAsync({
        memberId: enlargedCameraMember.id,
        payload: {
          expected_version: enlargedCameraMember.version,
          expected_track_revision: cameraMembers.data.track_revision,
        },
      });
      setManualBboxMode(false);
      pushToast({ msg: "2D 成员已删除", kind: "success" });
    } catch (error) {
      await cameraMembers.query.refetch();
      pushToast({
        msg: "2D 成员删除失败",
        sub: error instanceof Error ? error.message : "数据已变化，请重试",
        kind: "error",
      });
    }
  }, [cameraMembers, enlargedCam?.name, enlargedCameraMember, pushToast]);
  const triViewElevated = enlargedCam !== null;
  const visibleCameraRolesRef = useRef<ReadonlySet<string>>(new Set());
  const visibleCameraRoles = useMemo(() => {
    const roles = new Set<string>();
    if (enlargedRole) roles.add(enlargedRole);
    const dockedVisible =
      cameraPresentation === "docked" && Boolean(dockLayout?.panelVisible["camera-view"]);
    const floatingVisible =
      cameraPresentation === "floating" && (dockLayout?.cameraVisible ?? true);
    if (dockedVisible) {
      for (const camera of cameras) roles.add(camera.role);
    } else if (floatingVisible) {
      for (const [, groupCams] of cameraGroups) {
        groupCams.forEach((camera, index) => {
          const collapsed =
            cameraPanels[camera.role]?.collapsed ??
            (autoCollapseCameras || index >= CAMERA_STACK_VISIBLE);
          if (!collapsed) roles.add(camera.role);
        });
      }
    }
    const prev = visibleCameraRolesRef.current;
    if (prev.size === roles.size) {
      let identical = true;
      for (const role of roles) {
        if (!prev.has(role)) {
          identical = false;
          break;
        }
      }
      if (identical) return prev;
    }
    visibleCameraRolesRef.current = roles;
    return roles;
  }, [
    autoCollapseCameras,
    cameraGroups,
    cameraPanels,
    cameraPresentation,
    cameras,
    dockLayout?.cameraVisible,
    dockLayout?.panelVisible,
    enlargedRole,
  ]);
  useLayoutEffect(() => {
    const scene = sceneRef.current;
    if (!scene) return;
    scene.setTriViewElevated(triViewElevated);
    return () => scene.setTriViewElevated(false);
  }, [rendererStatus?.actualBackend, triViewElevated]);
  const cycleEnlargedCamera = useCallback(
    (dir: -1 | 1) => {
      if (cameras.length === 0) return;
      setEnlargedRole((prev) => {
        const idx = cameras.findIndex((c) => c.role === prev);
        const base = idx >= 0 ? idx : dir > 0 ? -1 : 0;
        const next = (base + dir + cameras.length) % cameras.length;
        return cameras[next].role;
      });
    },
    [cameras],
  );
  useEffect(() => {
    const scene = sceneRef.current;
    if (!scene) return;
    const fwd = frontCameraForward(cameras);
    scene.setViewForward(fwd?.[0] ?? 0, fwd?.[1] ?? 1);
  }, [cameras]);
  useEffect(() => {
    if (!enlargedRole) return;
    const onKey = (e: KeyboardEvent) => {
      if (isWorkbenchInteractionBlocked(e)) return;
      if (calibrationSheetOpen) return;
      if (e.key === "Escape") {
        e.preventDefault();
        if (seedMode) setSeedMode(false);
        else setEnlargedRole(null);
      } else {
        const direction = enlargedCameraNavigationDirection(e);
        if (direction === null) return;
        e.preventDefault();
        cycleEnlargedCamera(direction);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [calibrationSheetOpen, cycleEnlargedCamera, enlargedRole, seedMode]);
  useEffect(() => {
    if (!enlargedRole) {
      setSeedMode(false);
      setCalibrationSheetOpen(false);
    }
  }, [enlargedRole]);

  const releaseCameraTextureResources = useCallback((scene: PointCloudScene | null) => {
    scene?.setCameraTextureColorization(null);
    cameraTextureResourcesRef.current?.dispose();
    cameraTextureResourcesRef.current = null;
  }, []);

  useEffect(
    () => () => {
      releaseCameraTextureResources(sceneRef.current);
    },
    [originalOwner, releaseCameraTextureResources],
  );

  useEffect(() => {
    const scene = sceneRef.current;
    const pointCloudUrl = activePointCloudUrl;
    const frameReady =
      !!scene && !!stats && !!pointCloudUrl && loadedPointCloudUrl === pointCloudUrl;
    if (!colorizeOn) {
      colorizedRawRef.current = null;
      adjustedColorBufferRef.current = null;
      releaseCameraTextureResources(scene);
      scene?.setPointColors(null);
      scene?.setPointCloudVisible(true);
      setColorizing(false);
      return;
    }
    if (!scene || !frameReady) {
      if (!scene) {
        colorizedRawRef.current = null;
        adjustedColorBufferRef.current = null;
        releaseCameraTextureResources(null);
        setColorizing(false);
      }
      return;
    }
    const controller = new AbortController();
    if (!playbackActive) {
      setColorizing(true);
    }
    (async () => {
      try {
        const positions = scene.getPointPositions();
        const calibCams = cameras.filter((c) => c.calibration);
        if (!positions || calibCams.length === 0) return;
        const useTextureSampling = Boolean(rendererStatus?.actualBackend) && calibCams.length <= 6;
        if (useTextureSampling) {
          const nextResources = await prepareCameraTextureResources(
            pointCloudUrl,
            positions,
            calibCams.map((camera) => ({
              imageUrl: camera.image_url,
              calibration: camera.calibration!,
            })),
            controller.signal,
          );
          if (
            controller.signal.aborted ||
            originalOwner !== originalOwnerKey() ||
            sceneRef.current !== scene
          ) {
            nextResources.dispose();
            return;
          }
          const previousResources = cameraTextureResourcesRef.current;
          scene.setCameraTextureColorAdjust(colorAdjust);
          scene.setCameraTextureColorization(nextResources.samples);
          cameraTextureResourcesRef.current = nextResources;
          previousResources?.dispose();
          return;
        }
        const samples = (
          await Promise.all(
            calibCams.map((c) => loadCameraSample(c.image_url, c.calibration!, controller.signal)),
          )
        ).filter((s): s is CameraSample => s !== null);
        if (
          controller.signal.aborted ||
          originalOwner !== originalOwnerKey() ||
          samples.length === 0
        )
          return;
        const colors = await colorizePointsAsync(positions, scene.getBaseColors(), samples, {
          signal: controller.signal,
        });
        if (!controller.signal.aborted && originalOwner === originalOwnerKey()) {
          colorizedRawRef.current = colors;
          adjustedColorBufferRef.current = null;
          scene.setPointColors(
            isNeutralAdjust(colorAdjust) ? colors : adjustColors(colors, colorAdjust),
          );
        }
      } catch (error) {
        if (!controller.signal.aborted && originalOwner === originalOwnerKey()) {
          console.warn("[pointcloud-colorize] failed; showing height colors", error);
          releaseCameraTextureResources(scene);
          scene.setPointColors(null);
        }
      } finally {
        if (!controller.signal.aborted && originalOwner === originalOwnerKey()) {
          scene.setPointCloudVisible(true);
          setColorizing(false);
          markPointCloudPaint(
            "camera-color-ready",
            pointCloudUrl,
            () => !controller.signal.aborted && originalOwner === originalOwnerKey(),
          );
        }
      }
    })();
    return () => {
      controller.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    originalOwner,
    colorizeOn,
    cameras,
    loadedPointCloudUrl,
    activePointCloudUrl,
    rendererStatus?.actualBackend,
    stats,
    releaseCameraTextureResources,
  ]);

  useEffect(() => {
    const scene = sceneRef.current;
    if (scene && rendererStatus?.actualBackend) {
      scene.setCameraTextureColorAdjust(colorAdjust);
      return;
    }
    const raw = colorizedRawRef.current;
    if (!scene || !colorizeOn || !raw) return;
    if (isNeutralAdjust(colorAdjust)) {
      scene.setPointColors(raw);
      return;
    }
    if (!adjustedColorBufferRef.current || adjustedColorBufferRef.current.length !== raw.length) {
      adjustedColorBufferRef.current = new Float32Array(raw.length);
    }
    scene.setPointColors(adjustColors(raw, colorAdjust, adjustedColorBufferRef.current));
  }, [colorAdjust, colorizeOn, rendererStatus?.actualBackend]);

  useEffect(() => {
    sceneRef.current?.highlightPointMask(selectedPointMask?.point_indices ?? null);
  }, [selectedPointMask?.point_indices, stats]);

  const [playbackTrackId, setPlaybackTrackId] = useState<string | null>(null);
  const selectedTrackId = selectedAnn?.is_hidden ? null : (selectedAnn?.track_id ?? null);
  const {
    allowPitchRollGizmo,
    setAllowPitchRollGizmo,
    lockCameraOnObject,
    setLockCameraOnObject,
    followObject,
    setFollowObject,
    playObjectLoop,
    setPlayObjectLoop,
    aoiBox,
    handleToggleAoi,
    handleChangeAoi,
    handleCenterAoiOnSelection,
    handleResetAoi,
  } = useThreeDNavigation({
    sceneRef,
    rendererStatus,
    stats,
    taskId,
    effectiveTaskId,
    axisConvention,
    annotations,
    boxes,
    selectedId,
    selectedBox,
    selectedAnn,
    selectedPsrEditable,
    selectedTrackId,
    playbackTrackId,
    setDraftPsr,
    setForm,
    updateAnnotationWithHistory,
    onToggleTriView: dockLayout ? () => dockLayout.commands.toggle("tri-view") : undefined,
  });
  const {
    showHeadingIndicator,
    showEdgeDimensions,
    vicinityMargin,
    cameraPointDensity,
    cameraEnhanceContrast,
    handleCycleCameraPointDensity,
    handleToggleCameraEnhanceContrast,
    handleMoveToCameraPose,
    renderDisplayControl,
  } = useThreeDDisplayControls({
    sceneRef,
    rendererStatus,
    stats,
    selectedBox,
    baseColorMode,
    setBaseColorMode,
    colorizeOn,
    cameraCount: cameras.length,
    cameraPresentation,
    cameraDisplayState: dockLayout?.cameraDisplayState,
    layoutDisabled: dockLayout?.disabled,
    onSetCameraPresentation: dockLayout
      ? (mode) => dockLayout.commands.setCameraPresentation(mode)
      : undefined,
    onHideCameras: dockLayout ? () => dockLayout.commands.hide("camera-view") : undefined,
    workbenchCommon,
    workbenchPointcloud,
    onWorkbenchConfigChange,
    setPointCloudViewMode,
    aoiBox,
    onToggleAoi: handleToggleAoi,
    onChangeAoi: handleChangeAoi,
    onCenterAoiOnSelection: handleCenterAoiOnSelection,
    onResetAoi: handleResetAoi,
    lockCameraOnObject,
    followObject,
    onToggleLockCamera: () => setLockCameraOnObject((prev) => !prev),
    onToggleFollowObject: () => setFollowObject((prev) => !prev),
  });
  const showCameraPoints = depthOn || cameraPointDensity > 0;
  const getPointPositions = useMemo(() => {
    const scene = sceneRef.current;
    if (!showCameraPoints || !stats || scene?.getPointMaskSourceGeneration() == null) return;
    const positions = scene.getPointPositions();
    return positions ? () => positions : undefined;
  }, [showCameraPoints, stats]);

  useEffect(() => {
    if (!playbackActive || !playbackTrackId || !annotationsQuery.isSuccess) return;
    const member = annotations?.find((annotation) => annotation.track_id === playbackTrackId);
    if (member && member.id !== selectedId) onSelectBox(member.id);
  }, [
    annotations,
    annotationsQuery.isSuccess,
    onSelectBox,
    playbackActive,
    playbackTrackId,
    selectedId,
  ]);
  const highlightedIds = useMemo(() => {
    const s = new Set<string>();
    for (const id of selectedIds) s.add(id);
    if (selectedTrackId != null) {
      for (const a of annotations ?? []) {
        if (a.track_id === selectedTrackId) s.add(a.id);
      }
    }
    return s;
  }, [selectedIds, selectedTrackId, annotations]);

  useThreeDNeighborAlignment({
    sceneRef,
    taskId,
    annotations,
    boxes,
    overlayK,
    overlayScope,
    selectedTrackId,
    pointOverlayK,
    neighborPointCull,
    axisConvention,
    pcdDecimate: performanceConfig.pcdDecimate,
    setNeighborCulledCount,
    setNeighborMovedCount,
  });

  const selectedCameraVis = useMemo(() => {
    if (!selectedBox) return [] as { role: string; name: string; count: number }[];
    const corners = psrToCorners(selectedBox.center, selectedBox.size, selectedBox.rotation);
    return cameras
      .filter((c) => c.calibration)
      .map((c) => ({
        role: c.role,
        name: c.name,
        count: projectPoints(corners, c.calibration!).visible.filter(Boolean).length,
      }))
      .filter((v) => v.count > 0)
      .sort((a, b) => b.count - a.count);
  }, [selectedBox, cameras]);
  const bestCameraRole = selectedCameraVis[0]?.role ?? null;

  const [triZoomByAnnotation, setTriZoomByAnnotation] = useState(
    () => new Map<string, Record<TriView, number>>(),
  );
  const [triOverviewZoomByView, setTriOverviewZoomByView] = useState<Record<TriView, number>>(
    () => ({ ...DEFAULT_TRI_ZOOM_BY_VIEW }),
  );
  const [triOverviewOffset, setTriOverviewOffset] = useState<[number, number, number]>([0, 0, 0]);
  useEffect(() => {
    setTriOverviewOffset((prev) =>
      prev[0] === 0 && prev[1] === 0 && prev[2] === 0 ? prev : [0, 0, 0],
    );
  }, [effectiveTaskId]);
  const triZoomAnnotationId = !multiBoxSelected ? (selectedBox?.id ?? null) : null;
  const triZoomByView = useMemo(
    () =>
      triZoomAnnotationId
        ? (triZoomByAnnotation.get(triZoomAnnotationId) ?? DEFAULT_TRI_ZOOM_BY_VIEW)
        : triOverviewZoomByView,
    [triZoomAnnotationId, triZoomByAnnotation, triOverviewZoomByView],
  );
  const handleTriZoomChange = useCallback(
    (view: TriView, zoom: number) => {
      const clamped = clampTriZoom(zoom);
      if (!triZoomAnnotationId) {
        setTriOverviewZoomByView((current) => ({ ...current, [view]: clamped }));
        return;
      }
      setTriZoomByAnnotation((currentByAnnotation) => {
        const current = currentByAnnotation.get(triZoomAnnotationId) ?? DEFAULT_TRI_ZOOM_BY_VIEW;
        const next = new Map(currentByAnnotation);
        next.set(triZoomAnnotationId, { ...current, [view]: clamped });
        return next;
      });
    },
    [triZoomAnnotationId],
  );
  const baseTriOverviewBox = stats?.overviewBox ?? null;
  const triOverviewBox = useMemo(
    () => (baseTriOverviewBox ? translatePsrCenter(baseTriOverviewBox, triOverviewOffset) : null),
    [baseTriOverviewBox, triOverviewOffset],
  );
  const handleTriOverviewPan = useCallback((view: TriView, dU: number, dV: number) => {
    setTriOverviewOffset((current) => panOverviewOffset(current, view, dU, dV));
  }, []);
  const handleTriOverviewReset = useCallback(() => {
    setTriOverviewOffset([0, 0, 0]);
    setTriOverviewZoomByView({ ...DEFAULT_TRI_ZOOM_BY_VIEW });
  }, []);
  const triSelected = useMemo<TriSelected | null>(
    () =>
      selectedBox && !multiBoxSelected
        ? {
            center: selectedBox.center,
            size: selectedBox.size,
            rotation: selectedBox.rotation,
            color: selectedBox.color,
          }
        : null,
    [selectedBox, multiBoxSelected],
  );
  const handleEditPsr = useCallback(
    (psr: Psr, commit: boolean) => {
      if (!selectedId || !writeAllowedRef.current) return;
      fitRequestRef.current = null;
      const center: [number, number, number] = [psr.center[0], psr.center[1], psr.center[2]];
      const size: [number, number, number] = [psr.size[0], psr.size[1], psr.size[2]];
      const rotation: [number, number, number] = [
        psr.rotation[0],
        psr.rotation[1],
        psr.rotation[2],
      ];
      setForm(psrToForm({ center, size, rotation }));
      if (commit) {
        setDraftPsr(null);
        const geometry = boxGeometryFromPsr(
          { center, size, rotation },
          geometryConvention(selectedAnn?.geometry, axisConvention),
        );
        updateAnnotationWithHistory(
          selectedId,
          selectedAnn?.geometry?.type === "box_3d" ? { geometry: selectedAnn.geometry } : {},
          { geometry },
        );
      } else {
        setDraftPsr({ id: selectedId, psr, source: "triview" });
      }
    },
    [selectedId, selectedAnn?.geometry, axisConvention, updateAnnotationWithHistory],
  );

  const handleCancelCameraEdit = useCallback(
    (boxId: string, original: Psr) => {
      setDraftPsr(null);
      if (selectedId === boxId) setForm(psrToForm(original));
    },
    [selectedId],
  );

  const handleCameraEditError = useCallback(() => {
    pushToast({ msg: "相机标定不可逆，无法在图像中调整 3D 框", kind: "" });
  }, [pushToast]);

  const handleReprojectSelectedToCurrentConvention = useCallback(() => {
    if (!selectedId || !selectedBox || !selectedConventionMismatch || !selectedEditable) return;
    const src = unapplyConventionToPsr(
      {
        center: selectedBox.center,
        size: selectedBox.size,
        rotation: selectedBox.rotation,
      },
      selectedConventionMismatch,
    );
    const next = applyConventionToPsr(src, axisConvention);
    const geometry = boxGeometryFromPsr(next, axisConvention);
    setForm(psrToForm(next));
    updateAnnotationWithHistory(
      selectedId,
      selectedAnn?.geometry?.type === "box_3d" ? { geometry: selectedAnn.geometry } : {},
      { geometry },
    );
  }, [
    selectedId,
    selectedBox,
    selectedConventionMismatch,
    selectedEditable,
    axisConvention,
    selectedAnn?.geometry,
    updateAnnotationWithHistory,
  ]);

  const boxSelectRectRef = useElementStyle<HTMLDivElement>(
    previewRect
      ? ({
          "--rect-l": `${previewRect.l}px`,
          "--rect-t": `${previewRect.t}px`,
          "--rect-w": `${previewRect.w}px`,
          "--rect-h": `${previewRect.h}px`,
        } as CSSProperties)
      : undefined,
  );
  const modalRect = triFloatBounds
    ? {
        left: triFloatBounds.left,
        top: triFloatBounds.top,
        width: Math.max(0, triFloatBounds.right - triFloatBounds.left),
        height: Math.max(0, triFloatBounds.bottom - triFloatBounds.top),
      }
    : viewportWrapRef.current?.getBoundingClientRect();
  const cameraModalRef = useElementStyle<HTMLDivElement>({
    "--camera-edit-left": (modalRect?.left ?? 0) + "px",
    "--camera-edit-top": (modalRect?.top ?? 0) + "px",
    "--camera-edit-width": (modalRect?.width ?? 0) + "px",
    "--camera-edit-height": (modalRect?.height ?? 0) + "px",
    clipPath:
      modalRect && viewportRef.current && dockLayout
        ? viewportRegionClipPath(dockLayout.getVisibleRegions(viewportRef.current), modalRect)
        : undefined,
  } as CSSProperties);

  const selectionCardActionsRef = useRef({
    handleToggleLock,
    handleToggleHidden,
    handleDeleteSelected,
    handleDeletePointMask: (ann: NonNullable<typeof selectedAnn>) => {
      void history.commit([{ kind: "delete", annotation: ann }]);
      onSelectBox(null);
    },
    handleFitDefault,
    handleFitSize,
    handleFitBottom,
    handleFitYaw,
    handleFlipHeading,
    handleResetRotation,
    handleField,
    handleFieldBlur,
    handleChangeAttributes,
  });
  selectionCardActionsRef.current = {
    handleToggleLock,
    handleToggleHidden,
    handleDeleteSelected,
    handleDeletePointMask: (ann: NonNullable<typeof selectedAnn>) => {
      void history.commit([{ kind: "delete", annotation: ann }]);
      onSelectBox(null);
    },
    handleFitDefault,
    handleFitSize,
    handleFitBottom,
    handleFitYaw,
    handleFlipHeading,
    handleResetRotation,
    handleField,
    handleFieldBlur,
    handleChangeAttributes,
  };
  const stableSelectionCardActions = useMemo(
    () => ({
      onToggleLock: () => selectionCardActionsRef.current.handleToggleLock(),
      onToggleHidden: () => selectionCardActionsRef.current.handleToggleHidden(),
      onDeleteSelected: () => selectionCardActionsRef.current.handleDeleteSelected(),
      onDeletePointMask: (ann: NonNullable<typeof selectedAnn>) =>
        selectionCardActionsRef.current.handleDeletePointMask(ann),
      onFitDefault: () => selectionCardActionsRef.current.handleFitDefault(),
      onFitSize: () => selectionCardActionsRef.current.handleFitSize(),
      onFitBottom: () => selectionCardActionsRef.current.handleFitBottom(),
      onFitYaw: () => selectionCardActionsRef.current.handleFitYaw(),
      onFlipHeading: () => selectionCardActionsRef.current.handleFlipHeading(),
      onResetRotation: () => selectionCardActionsRef.current.handleResetRotation(),
      onFieldChange: (field: PsrField, value: string) =>
        selectionCardActionsRef.current.handleField(field, value),
      onFieldBlur: (field: PsrField) => selectionCardActionsRef.current.handleFieldBlur(field),
      onChangeAttributes: (attributes: Record<string, unknown>) =>
        selectionCardActionsRef.current.handleChangeAttributes(attributes),
    }),
    [],
  );

  const selectedBoxForCard = useMemo<SceneBox | null>(() => {
    if (selectedBox) return selectedBox;
    if (selectedAnn?.geometry?.type !== "box_3d") return null;
    const psr = applyConventionToPsr(selectedAnn.geometry, axisConvention);
    return {
      id: selectedAnn.id,
      center: [psr.center[0], psr.center[1], psr.center[2]],
      size: [psr.size[0], psr.size[1], psr.size[2]],
      rotation: [psr.rotation[0], psr.rotation[1], psr.rotation[2]],
      color: "#888888",
      selected: true,
    };
  }, [axisConvention, selectedAnn, selectedBox]);
  const selectedBoxForm = useMemo(
    () =>
      form ??
      (selectedBoxForCard
        ? psrToForm({
            center: selectedBoxForCard.center,
            size: selectedBoxForCard.size,
            rotation: selectedBoxForCard.rotation,
          })
        : null),
    [form, selectedBoxForCard],
  );
  const selectedPointMaskForCard =
    selectedPointMask ??
    (selectedAnn?.geometry?.type === "point_mask_3d" ? selectedAnn.geometry : null);

  useEffect(() => {
    if (!onSelectionCardChange || playbackActive) return;
    if (multiBoxSelected) {
      const selectedBoxIdSet = new Set(selectedBoxIds);
      const selectedBoxAnns = (annotations ?? []).filter((ann) => selectedBoxIdSet.has(ann.id));
      onSelectionCardChange({
        kind: "multi-box",
        readOnly,
        selectedBoxIds,
        allLocked: selectedBoxAnns.length > 0 && selectedBoxAnns.every((ann) => ann.is_locked),
        allHidden: selectedBoxAnns.length > 0 && selectedBoxAnns.every((ann) => ann.is_hidden),
        onDeleteSelected: stableSelectionCardActions.onDeleteSelected,
      });
      return;
    }
    if (selectedBoxForCard && selectedBoxForm && selectedAnn) {
      onSelectionCardChange({
        kind: "box_3d",
        readOnly,
        box: selectedBoxForCard,
        annotation: selectedAnn,
        form: selectedBoxForm,
        selectedEditable,
        selectedPsrEditable: selectedPsrEditable && Boolean(selectedBox),
        selectedLocked,
        selectedHidden,
        attributeSchema: boxAttributeSchema,
        onToggleLock: stableSelectionCardActions.onToggleLock,
        onToggleHidden: stableSelectionCardActions.onToggleHidden,
        onDeleteSelected: stableSelectionCardActions.onDeleteSelected,
        onFitDefault: stableSelectionCardActions.onFitDefault,
        onFitSize: stableSelectionCardActions.onFitSize,
        onFitBottom: stableSelectionCardActions.onFitBottom,
        onFitYaw: stableSelectionCardActions.onFitYaw,
        onFlipHeading: stableSelectionCardActions.onFlipHeading,
        onResetRotation: stableSelectionCardActions.onResetRotation,
        onFieldChange: stableSelectionCardActions.onFieldChange,
        onFieldBlur: stableSelectionCardActions.onFieldBlur,
        onChangeAttributes: stableSelectionCardActions.onChangeAttributes,
      });
      return;
    }
    if (selectedPointMaskForCard && selectedAnn) {
      onSelectionCardChange({
        kind: "point_mask_3d",
        readOnly,
        pointMask: selectedPointMaskForCard,
        annotation: selectedAnn,
        selectedEditable: !readOnly && !selectedLocked && !fittingSavePending,
        selectedLocked,
        selectedHidden,
        onToggleLock: stableSelectionCardActions.onToggleLock,
        onToggleHidden: stableSelectionCardActions.onToggleHidden,
        onDeletePointMask: stableSelectionCardActions.onDeletePointMask,
      });
      return;
    }
    onSelectionCardChange(null);
  }, [
    annotations,
    boxAttributeSchema,
    fittingSavePending,
    multiBoxSelected,
    onSelectionCardChange,
    playbackActive,
    readOnly,
    selectedAnn,
    selectedBox,
    selectedBoxForCard,
    selectedBoxForm,
    selectedBoxIds,
    selectedEditable,
    selectedHidden,
    selectedLocked,
    selectedPointMaskForCard,
    selectedPsrEditable,
    stableSelectionCardActions,
  ]);
  useEffect(() => () => onSelectionCardChange?.(null), [onSelectionCardChange]);

  const [canvasVisible, setCanvasVisible] = useState(true);
  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const measure = () => {
      const rect = viewport.getBoundingClientRect();
      setCanvasVisible(
        rect.width > 0 &&
          rect.height > 0 &&
          (!dockLayout || dockLayout.getVisibleRegions(viewport).length > 0),
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [dockLayout]);
  const originalError = manifest?.original_error
    ? "点云原件不可用，请检查原件归属、存储位置和访问权限"
    : null;
  const frameError = error || originalError || annotationsQuery.error || loadError || rendererError;
  const frameState = {
    taskId: effectiveTaskId,
    status: frameError
      ? ("error" as const)
      : effectiveTaskId &&
          manifest?.task_id === effectiveTaskId &&
          annotationsQuery.isSuccess &&
          manifest.point_cloud_url &&
          loadedPointCloudUrl === manifest.point_cloud_url &&
          stats &&
          !pointCloudLoading
        ? ("ready" as const)
        : ("loading" as const),
    error: frameError
      ? String(frameError instanceof Error ? frameError.message : frameError)
      : null,
  };
  const playbackBlockedReason =
    shellPlaybackBlockedReason ||
    (hasInvalidDraft
      ? "请先修正或取消未完成的数值输入"
      : hasPendingPatch
        ? "数值修改正在等待保存"
        : isSaving ||
            createAnnotation.isPending ||
            deleteAnnotation.isPending ||
            history.busy ||
            boxCreationSaving
          ? "标注正在保存"
          : saveError || createAnnotation.error || deleteAnnotation.error || boxCreationIssue
            ? "标注保存失败，请先重试或修正"
            : draftPsr || isBoxSelecting
              ? "请先结束当前拖动"
              : pointMaskPolygonPoints.length > 0 ||
                  measurementDraft.length > 0 ||
                  threeDTool === "box" ||
                  threeDTool === "point-mask"
                ? "请先完成或取消绘制，再切回选择工具"
                : enlargedRole || calibrationSheetOpen || framePicker || classPickerAnchor
                  ? "请先关闭编辑面板"
                  : null);

  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    if (boxCreationSaving && placing) {
      el.style.cursor = "";
    } else if (drawingSelection || measuring) {
      el.style.cursor = WORKBENCH_CROSSHAIR_CURSOR;
    } else {
      el.style.cursor = WORKBENCH_SELECT_CURSOR;
    }
  }, [drawingSelection, measuring, boxCreationSaving, placing]);

  const selectedStatusSummary = selectedBox
    ? [
        `选中 ${selectedClass ?? ""} 中心 [${selectedBox.center.map((n) => n.toFixed(2)).join(", ")}]`,
        selectedCameraVis.length > 0
          ? `投影可见于 ${selectedCameraVis.length} 相机 · 正对 ${selectedCameraVis[0].name}`
          : null,
      ]
        .filter(Boolean)
        .join(" · ")
    : null;

  useEffect(() => {
    if (!onViewportStatusChange) return;
    if (playbackActive && !rendererError && !error) return;
    onViewportStatusChange({
      taskId,
      activePointCloudUrl,
      loadedPointCloudUrl,
      rendererStatus,
      rendererError,
      stats,
      colorizing,
      manifestLoading: isLoading,
      pointCloudLoading,
      boxCount: boxes.length,
      pointMaskCount: pointMasks.length,
      measurementCount: completedMeasurements.length,
      neighborCulledCount,
      neighborMovedCount,
      selectedSummary: selectedStatusSummary,
    });
  }, [
    activePointCloudUrl,
    boxes.length,
    colorizing,
    completedMeasurements.length,
    error,
    isLoading,
    loadedPointCloudUrl,
    neighborCulledCount,
    neighborMovedCount,
    onViewportStatusChange,
    playbackActive,
    pointCloudLoading,
    pointMasks.length,
    rendererError,
    rendererStatus,
    selectedStatusSummary,
    stats,
    taskId,
  ]);

  useEffect(() => () => onViewportStatusChange?.(null), [onViewportStatusChange]);

  const activeLoopTrackId = playObjectLoop && playbackActive ? playbackTrackId : null;
  const trackActionsStateRef = useRef({ onSelectBox, handlePlaybackActiveChange, playbackActive });
  trackActionsStateRef.current = { onSelectBox, handlePlaybackActiveChange, playbackActive };
  const togglePlayObjectLoop = useCallback(
    (targetTrackId: string) => {
      const actions = trackActionsStateRef.current;
      if (activeLoopTrackId === targetTrackId) {
        actions.handlePlaybackActiveChange(false);
        setPlayObjectLoop(false);
        return;
      }
      setPlaybackTrackId(targetTrackId);
      setPlayObjectLoop(true);
      if (!actions.playbackActive) actions.handlePlaybackActiveChange(true);
    },
    [activeLoopTrackId, setPlayObjectLoop],
  );

  useEffect(() => {
    if (!onTrackActionsBridgeChange) return;
    onTrackActionsBridgeChange({
      openTrackOps: (targetTrackId: string) => {
        const match = (annotationsRef.current ?? []).find((a) => a.track_id === targetTrackId);
        if (match) trackActionsStateRef.current.onSelectBox(match.id);
        onOpenTrackWorkbench?.({
          view: "track",
          trackOperation: "mark_absent",
        });
      },
      togglePlayObjectLoop,
      activeLoopTrackId,
    });
  }, [activeLoopTrackId, onOpenTrackWorkbench, onTrackActionsBridgeChange, togglePlayObjectLoop]);

  useEffect(() => () => onTrackActionsBridgeChange?.(null), [onTrackActionsBridgeChange]);

  const selectedTimelineTrack = useMemo(
    () =>
      selectedTrackId && sceneTimelineSnapshot
        ? (sceneTimelineSnapshot.tracks.find((item) => item.track_id === selectedTrackId) ?? null)
        : null,
    [sceneTimelineSnapshot, selectedTrackId],
  );
  const selectedTrackJumps = useMemo(
    () =>
      resolveSceneTrackJumpTargets(
        selectedTimelineTrack,
        sceneTimelineSnapshot?.currentFrame ?? null,
      ),
    [sceneTimelineSnapshot?.currentFrame, selectedTimelineTrack],
  );
  const selectedTrackSpansMultipleFrames = useMemo(() => {
    const spans = selectedTimelineTrack?.spans ?? [];
    if (spans.length === 0) return false;
    let minF = Infinity;
    let maxF = -Infinity;
    for (const span of spans) {
      if (span.start_frame < minF) minF = span.start_frame;
      if (span.end_frame > maxF) maxF = span.end_frame;
    }
    return Number.isFinite(minF) && maxF > minF;
  }, [selectedTimelineTrack]);
  const threeDTrackContextActions = useMemo<TrackContextAction[]>(() => {
    if (!selectedBox || !selectedAnn) return [];
    const actions: TrackContextAction[] = [];
    if (!readOnly && !selectedAnn.is_locked) {
      actions.push({
        id: "propagate-next",
        label: "延续到下帧",
        shortcut: "Shift+→",
        onClick: () => onCrossFramePropagate("next"),
      });
      if (selectedTrackId) {
        actions.push({
          id: "interpolate",
          label: "插值填充…",
          onClick: () => {
            const rect = viewportRef.current?.getBoundingClientRect();
            setFramePicker({
              mode: "interpolate",
              anchor: {
                left: rect ? Math.round(rect.left + rect.width / 2) : 400,
                top: rect ? Math.round(rect.top + 48) : 160,
              },
            });
          },
        });
        actions.push({
          id: "track-ops",
          label: "轨迹操作…",
          shortcut: "O",
          onClick: () =>
            onOpenTrackWorkbench?.({
              view: "track",
              trackOperation: "mark_absent",
            }),
        });
      }
      actions.push({
        id: "flip-heading",
        label: "翻转 180°",
        shortcut: "Shift+F",
        onClick: handleFlipHeading,
      });
    }
    if (selectedTrackId && selectedTrackSpansMultipleFrames) {
      actions.push({
        id: "play-object-loop",
        label: activeLoopTrackId === selectedTrackId ? "停止播目标" : "播目标",
        active: activeLoopTrackId === selectedTrackId,
        onClick: () => togglePlayObjectLoop(selectedTrackId),
      });
    }
    return actions;
  }, [
    activeLoopTrackId,
    handleFlipHeading,
    onCrossFramePropagate,
    onOpenTrackWorkbench,
    readOnly,
    selectedAnn,
    selectedBox,
    selectedTrackId,
    selectedTrackSpansMultipleFrames,
    togglePlayObjectLoop,
  ]);

  return (
    <div
      ref={stageRootRef}
      className={ROOT}
      data-scene-playback={playbackActive ? "playing" : "paused"}
      data-scene-frame-state={frameState.status}
      onPointerDownCapture={(event) => {
        const target = event.target as HTMLElement;
        if (playbackActive && target.closest('[data-testid="tri-view-renderer-panel"]')) {
          event.preventDefault();
          event.stopPropagation();
          handlePlaybackActiveChange(false);
        }
      }}
    >
      <ViewportDisplayHeader
        surface="3d"
        userId={userId}
        renderControl={renderDisplayControl}
        leadingSlot={
          reviewDiffMode !== undefined && onSetReviewDiffMode ? (
            <ReviewDiffModeControl diffMode={reviewDiffMode} onSetDiffMode={onSetReviewDiffMode} />
          ) : undefined
        }
        trailingSlot={
          <ThreeDViewTrailingControls
            viewMode={pointCloudViewMode}
            onBevView={handleBevView}
            onResetView={handleResetView}
          />
        }
      />
      {sceneTimelineSnapshot && (
        <TrackContextBar
          testId="three-d-track-context-bar"
          ariaLabel="当前 3D 场景轨迹"
          frameLabel={`场景帧 F${sceneTimelineSnapshot.currentFrame}/${sceneTimelineSnapshot.frameCount}`}
          frameTestId="three-d-track-context-frame"
          frameBadge={playbackActive ? { label: "回放只读", tone: "amber" } : null}
          track={
            selectedBox && selectedAnn
              ? {
                  numberLabel:
                    selectedTrackId && trackRegistryRef.current.map.has(selectedTrackId)
                      ? `#${trackRegistryRef.current.map.get(selectedTrackId)}`
                      : null,
                  className: selectedClass ?? selectedAnn.class_name,
                  shortId: selectedTrackId ? shortTrackId(selectedTrackId) : null,
                  color: selectedBox.color,
                  stateLabel:
                    selectedAnn.temporal_role === "keyframe"
                      ? "关键帧"
                      : selectedAnn.temporal_role === "derived"
                        ? "派生"
                        : "单帧",
                  stateTone:
                    selectedAnn.temporal_role === "keyframe"
                      ? "emerald"
                      : selectedAnn.temporal_role === "derived"
                        ? "info"
                        : "muted",
                  locked: Boolean(selectedAnn.is_locked),
                  hidden: Boolean(selectedAnn.is_hidden),
                  readOnly,
                }
              : activeStickyTrack
                ? {
                    numberLabel:
                      activeStickyTrack.trackNumber != null
                        ? `#${activeStickyTrack.trackNumber}`
                        : trackRegistryRef.current.map.has(activeStickyTrack.trackId)
                          ? `#${trackRegistryRef.current.map.get(activeStickyTrack.trackId)}`
                          : null,
                    className: activeStickyTrack.className,
                    shortId: shortTrackId(activeStickyTrack.trackId),
                    color: resolveObjectColorForCanvas(
                      activeStickyTrack.trackId,
                      activeStickyTrack.className,
                      objectColorState,
                    ),
                    stateLabel: "粘轨迹",
                    stateTone: "info",
                    readOnly,
                  }
                : null
          }
          emptySummary={
            sceneTimelineSnapshot.tracks.length > 0
              ? `选择 3D 框查看跨帧状态（共 ${sceneTimelineSnapshot.tracks.length} 条轨迹）`
              : "选择 3D 框查看跨帧状态"
          }
          previousTarget={
            selectedBox && selectedTrackId
              ? {
                  label: selectedTrackJumps.usesKeyframes ? "上一关键帧" : "上一轨迹帧",
                  frame: selectedTrackJumps.previousFrame,
                  onJump: (frame) => sceneTimelineSnapshot.seekToFrame(frame, selectedTrackId),
                }
              : null
          }
          nextTarget={
            selectedBox && selectedTrackId
              ? {
                  label: selectedTrackJumps.usesKeyframes ? "下一关键帧" : "下一轨迹帧",
                  frame: selectedTrackJumps.nextFrame,
                  onJump: (frame) => sceneTimelineSnapshot.seekToFrame(frame, selectedTrackId),
                }
              : null
          }
          actions={
            !selectedBox && activeStickyTrack && onDetachStickyTrack
              ? [
                  {
                    id: "detach-sticky",
                    label: "脱离轨迹",
                    shortcut: "Esc",
                    onClick: onDetachStickyTrack,
                  },
                ]
              : threeDTrackContextActions
          }
        />
      )}
      <div ref={viewportWrapRef} className={VIEWPORT_WRAP}>
        <div
          ref={viewportRef}
          className={
            drawingSelection || measuring
              ? `${VIEWPORT} ${boxCreationSaving && placing ? CREATION_BLOCKED : PLACING}`
              : VIEWPORT
          }
          data-testid="pc-viewport"
          tabIndex={0}
          role="region"
          aria-label="点云标注画布"
          aria-haspopup={keyboardMenuAvailable ? "menu" : undefined}
          onKeyDown={(event) => {
            if (!keyboardMenuAvailable) return;
            openCanvasMenuFromKey(event, (x, y) => {
              setCtxTargetId(selectedBox?.id ?? null);
              contextMenu.openAt(x, y);
            });
          }}
          onMouseDown={handleViewportMouseDown}
          onMouseMove={handleViewportMouseMove}
          onClick={handleViewportClick}
          onDoubleClick={handleViewportDoubleClick}
          onContextMenu={handleContextMenu}
        />

        {previewRect && <div ref={boxSelectRectRef} className={BOX_SELECT_RECT} />}
        {(previewPath.length > 0 || pointMaskPolygonPoints.length > 0) &&
          (() => {
            const r = viewportRef.current?.getBoundingClientRect();
            const draft = r
              ? pointMaskPolygonPoints.map((p) => ({ x: p.x - r.left, y: p.y - r.top }))
              : [];
            const points =
              previewPath.length > 0
                ? previewPath
                : [...draft, ...(pointMaskCursor ? [pointMaskCursor] : [])];
            const svgPoints = points.map((p) => `${p.x},${p.y}`).join(" ");
            return (
              <svg className={POINT_MASK_PATH_PREVIEW} aria-hidden="true">
                <polyline
                  className="[fill:none] [stroke:var(--sc-canvas-selection)] [stroke-width:2] [stroke-linejoin:round] [stroke-linecap:round]"
                  points={svgPoints}
                />
                {draft.map((p, i) => (
                  <circle
                    className="[fill:var(--sc-canvas-surface)] [stroke:var(--sc-canvas-selection)] [stroke-width:2]"
                    key={`${p.x}:${p.y}:${i}`}
                    cx={p.x}
                    cy={p.y}
                    r="3"
                  />
                ))}
              </svg>
            );
          })()}

        {pointMasking && pointMaskSelectMode === "brush" && pointMaskCursor && (
          <svg className={POINT_MASK_PATH_PREVIEW} aria-hidden="true">
            <circle
              className="[fill:none] [stroke:var(--sc-canvas-selection)] [stroke-width:1.5] [stroke-dasharray:4_3]"
              cx={pointMaskCursor.x}
              cy={pointMaskCursor.y}
              r={pointMaskBrushRadiusPx}
            />
          </svg>
        )}

        <ThreeDToolBar
          tool={threeDTool}
          readOnly={readOnly}
          transformMode={transformMode}
          onSetTransformMode={handleSetTransformMode}
          allowPitchRollGizmo={allowPitchRollGizmo}
          onToggleAllowPitchRollGizmo={() => setAllowPitchRollGizmo((prev) => !prev)}
          hasSelectedBox={Boolean(selectedBox)}
          selectedBoxEditable={selectedPsrEditable}
          selectedBoxLabel={selectedBox ? (selectedClass ?? "3D 框") : null}
          onFitSizeAndBottom={handleFitDefault}
          onFitSize={handleFitSize}
          onFitBottom={handleFitBottom}
          onFitYaw={handleFitYaw}
          onFlipHeading={handleFlipHeading}
          activeClass={activeClass}
          canPlaceBox={canPlaceBox}
          boxPlaceClass={boxPlaceClass}
          boxCreationSaving={boxCreationSaving}
          boxCreationIssue={boxCreationIssue}
          isBoxSelecting={isBoxSelecting}
          activeClassBoxSize={activeClassBoxSize}
          onChangeActiveClassBoxSize={handleChangeActiveClassBoxSize}
          onResetActiveClassBoxSize={handleResetActiveClassBoxSize}
          onExitTool={() => onSetThreeDTool("select")}
          pointMaskSelectMode={pointMaskSelectMode}
          canPlacePointMask={canPlacePointMask}
          onSetPointMaskSelectMode={(next) => {
            if (next === "brush") {
              setPointMaskBrushActive(true);
            } else {
              setPointMaskBrushActive(false);
              onWorkbenchConfigChange({ pointcloud: { pointMaskSelectMode: next } });
            }
          }}
          pointMaskDrawMode={pointMaskDrawMode}
          onSetPointMaskDrawMode={setPointMaskDrawMode}
          pointMaskDepthGate={pointMaskDepthGate}
          onChangePointMaskDepthGate={(patch) =>
            setPointMaskDepthGate((prev) => ({ ...prev, ...patch }))
          }
          pointMaskBrushRadiusPx={pointMaskBrushRadiusPx}
          onChangePointMaskBrushRadiusPx={setPointMaskBrushRadiusPx}
          regionGrowRadiusM={regionGrowRadiusM}
          onChangeRegionGrowRadiusM={setRegionGrowRadiusM}
          measurementDraftCount={measurementDraft.length}
          measurementDraftSummary={measurementDraftSummary}
          completedMeasurements={completedMeasurements}
          onCompleteMeasurement={completeMeasurement}
          onClearMeasurementDraft={() => setMeasurementDraft([])}
          onClearAllMeasurements={() => setCompletedMeasurements([])}
          onToggleMeasurementVisible={toggleMeasurementVisible}
          onDeleteMeasurement={deleteMeasurement}
        />

        <ContextMenu
          open={contextMenu.open && contextMenuItems.length > 0}
          x={contextMenu.x}
          y={contextMenu.y}
          trigger={viewportRef.current}
          items={contextMenuItems}
          onClose={closeContextMenu}
        />
        {classPickerAnchor && (
          <ClassPickerPopover
            position="fixed"
            anchor={classPickerAnchor}
            classes={boxClasses}
            recent={[]}
            defaultClass={selectedClass ?? boxClasses[0] ?? ""}
            title="改类别"
            onPick={(cls) => {
              handleChangeClass(cls);
              setClassPickerAnchor(null);
            }}
            onCancel={() => setClassPickerAnchor(null)}
          />
        )}
        {framePicker && taskId && (
          <FramePicker
            taskId={taskId}
            frameIndex={manifest?.frame_index ?? null}
            sceneTotalFrames={manifest?.scene_total_frames ?? null}
            mode={framePicker.mode}
            anchor={framePicker.anchor}
            pushToast={pushToast}
            onConfirm={({ targetTaskId, targetFrame }) => {
              if (framePicker.mode === "propagate") {
                onCrossFramePropagateToTask(targetTaskId, targetFrame);
              } else if (selectedTrackId != null) {
                onCrossFrameInterpolate(selectedTrackId, targetTaskId);
              }
              setFramePicker(null);
            }}
            onCancel={() => setFramePicker(null)}
          />
        )}

        {conventionMismatches.length > 0 && (
          <div className={MISMATCH_BANNER}>
            <span>{conventionMismatches.length} 个 3D 标注创建时的坐标系与当前数据集不一致。</span>
            <button
              type="button"
              className={BTN}
              disabled={!selectedConventionMismatch || !selectedEditable}
              onClick={handleReprojectSelectedToCurrentConvention}
            >
              按当前约定重投影选中
            </button>
          </div>
        )}

        <ThreeDViewportNotice
          manifestError={Boolean(error)}
          originalError={originalError}
          loadError={loadError}
          rendererError={rendererError}
          pointMaskUnsupported={threeDTool === "point-mask" && !canPlacePointMask}
        />

        {dockLayout?.targets["tri-view"] &&
          createPortal(
            <div className="flex h-full min-h-0 flex-col">
              <TriViewPanel
                scene={sceneRef.current}
                selected={triSelected}
                overviewBox={triOverviewBox}
                boxes={boxes}
                editable={!!triSelected && selectedPsrEditable}
                active={dockLayout.panelVisible["tri-view"]}
                layoutKey={dockLayout.layoutKey}
                getVisibleRegions={dockLayout.getVisibleRegions}
                zoomByView={triZoomByView}
                vicinityMargin={vicinityMargin}
                showHeadingIndicator={showHeadingIndicator}
                showEdgeDimensions={showEdgeDimensions}
                onZoomChange={handleTriZoomChange}
                onSelectBox={onSelectBox}
                onOverviewPan={handleTriOverviewPan}
                onOverviewReset={handleTriOverviewReset}
                onEditPsr={handleEditPsr}
              />
            </div>,
            dockLayout.targets["tri-view"],
          )}
        {dockLayout?.targets["camera-view"] &&
          createPortal(
            <CameraDockPanel
              cameras={cameras}
              frameIndex={displayManifest?.frame_index ?? null}
              playbackActive={playbackActive}
              onDisplayedImageChange={handleCameraImageDisplayed}
              boxes={boxes}
              highlightedIds={highlightedIds}
              onSelectBox={onSelectBox}
              bestRole={bestCameraRole}
              getPointPositions={getPointPositions}
              showDepth={depthOn}
              pointDensity={cameraPointDensity}
              onCyclePointDensity={handleCycleCameraPointDensity}
              enhanceContrast={cameraEnhanceContrast}
              onToggleEnhanceContrast={handleToggleCameraEnhanceContrast}
              onMoveToCameraPose={handleMoveToCameraPose}
              onEnlarge={setEnlargedRole}
              visible={cameraPresentation === "docked" && dockLayout.panelVisible["camera-view"]}
              loading={isLoading && cameras.length === 0}
              error={error && cameras.length === 0 ? "相机数据加载失败" : null}
              resetKey={cameraResetKey}
            />,
            dockLayout.targets["camera-view"],
          )}

        <ThreeDCameraOverlayLayer
          showFloatingPanels={
            cameraPresentation === "floating" && (dockLayout?.cameraVisible ?? true)
          }
          frameIndex={displayManifest?.frame_index ?? null}
          playbackActive={playbackActive}
          onDisplayedImageChange={handleCameraImageDisplayed}
          cameraGroups={cameraGroups}
          cameras={cameras}
          boxes={boxes}
          highlightedIds={highlightedIds}
          onSelectBox={onSelectBox}
          bestCameraRole={bestCameraRole}
          getPointPositions={getPointPositions}
          depthOn={depthOn}
          cameraPointDensity={cameraPointDensity}
          onCycleCameraPointDensity={handleCycleCameraPointDensity}
          cameraEnhanceContrast={cameraEnhanceContrast}
          onToggleCameraEnhanceContrast={handleToggleCameraEnhanceContrast}
          onMoveToCameraPose={handleMoveToCameraPose}
          autoCollapseCameras={autoCollapseCameras}
          qualitySafeFloatBounds={qualitySafeFloatBounds}
          cameraPanels={cameraPanels}
          onCameraPanelPosition={handleCameraPanelPosition}
          onCameraPanelCollapsed={handleCameraPanelCollapsed}
          enlargedCam={enlargedCam}
          calibrationSheetOpen={calibrationSheetOpen}
          cameraModalRef={cameraModalRef}
          setEnlargedRole={setEnlargedRole}
          readOnly={readOnly}
          boxPlaceClass={boxPlaceClass}
          seedMode={seedMode}
          setSeedMode={setSeedMode}
          manualBboxMode={manualBboxMode}
          setManualBboxMode={setManualBboxMode}
          setBoxCreationIssue={setBoxCreationIssue}
          boxCreationSaving={boxCreationSaving}
          boxCreationIssue={boxCreationIssue}
          enlargedCalibrationSource={enlargedCalibrationSource}
          setCalibrationSheetOpen={setCalibrationSheetOpen}
          cycleEnlargedCamera={cycleEnlargedCamera}
          selectedAnn={selectedAnn}
          cameraMembers={cameraMembers}
          enlargedCameraMember={enlargedCameraMember}
          onManualBboxCommit={handleManualBboxCommit}
          onManualVisibilityChange={handleManualVisibilityChange}
          onDeleteManualBbox={handleDeleteManualBbox}
          onSeedBox={handleSeedBox}
          threeDTool={threeDTool}
          selectedPsrEditable={selectedPsrEditable}
          selectedBox={selectedBox}
          onEditPsr={handleEditPsr}
          onCancelCameraEdit={handleCancelCameraEdit}
          onCameraEditError={handleCameraEditError}
        />
        {qualityPanelOpen && project && manifest?.scene_id && (
          <PointCloudQualityPanel
            projectId={project.id}
            sceneId={manifest.scene_id}
            taskId={taskId ?? ""}
            canScanScene={qualityCanScanScene}
            canGovern={qualityCanScanScene}
            qualityConfig={
              project.point_cloud_quality_config as PointCloudQualityConfig | undefined
            }
            classes={boxClasses}
            onClose={() => setQualityPanelOpen(false)}
            onLocate={handleLocateQualityIssue}
          />
        )}
        {calibrationSheetOpen &&
          enlargedCalibrationSource?.calibration &&
          enlargedCalibrationSource.calibration_revision &&
          enlargedCalibrationSource.calibration_digest && (
            <Suspense fallback={null}>
              <SensorCalibrationSheet
                open
                onOpenChange={setCalibrationSheetOpen}
                taskId={taskId}
                projectId={resolvedProjectId || null}
                cameraName={enlargedCalibrationSource.name}
                cameraRole={enlargedCalibrationSource.role}
                calibration={enlargedCalibrationSource.calibration}
                revision={enlargedCalibrationSource.calibration_revision}
                digest={enlargedCalibrationSource.calibration_digest}
                canManage={!readOnly && canManageCalibration}
              />
            </Suspense>
          )}
      </div>
      <ThreeDPlaybackDock
        stageRootRef={stageRootRef}
        taskId={effectiveTaskId}
        trackId={playbackActive ? (playbackTrackId ?? selectedTrackId) : selectedTrackId}
        selectedTrackLabel={selectedClass}
        frameState={frameState}
        onRetryFrame={() => {
          void manifestQuery.refetch();
          void annotationsQuery.refetch();
          retryLoad();
        }}
        playbackActive={playbackActive && committingTarget === null}
        committingTarget={committingTarget}
        onPlaybackActiveChange={handlePlaybackActiveChange}
        onDisplayPlaybackFrame={handleDisplayPlaybackFrame}
        playbackBlockedReason={playbackBlockedReason}
        onPlaybackTrackChange={setPlaybackTrackId}
        visible={canvasVisible}
        prefetchDepthRasters={rendererStatus?.actualBackend === "webgpu" && colorizeOn}
        prefetchDecimateThreshold={performanceConfig.pcdDecimate}
        visibleCameraRoles={visibleCameraRoles}
        onNavigateFrame={handleTimelineNavigate}
        onSelectTrack={handleSelectTimelineTrack}
        qualityMarkers={qualityMarkers}
        qualityIssueCount={qualityIssuesQuery.data?.total ?? 0}
        onOpenQuality={qualityAllowed ? () => setQualityPanelOpen(true) : undefined}
        enlargedCameraOverlay={enlargedRole !== null}
        dockPreference={playbackDock}
        onDockPreferenceChange={(next) => onWorkbenchLayoutChange({ playbackDock: { "3d": next } })}
        onSceneTracksChange={setSceneTracks}
        onSceneContextChange={onSceneContextChange}
        onSceneTimelineSnapshotChange={handleSceneTimelineSnapshotChange}
        playObjectLoop={playObjectLoop}
        onPlayObjectLoopChange={setPlayObjectLoop}
        onOpenTrackWorkbench={onOpenTrackWorkbench}
      />
    </div>
  );
}

export default ThreeDWorkbench;
