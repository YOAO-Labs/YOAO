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
  type SetStateAction,
} from "react";
import type { CSSProperties } from "react";
import { createPortal } from "react-dom";
import { useWorkbench3DLayout } from "../../layout/Workbench3DLayoutContext";
import { CameraDockPanel } from "./CameraDockPanel";
import { Camera2DStage } from "./Camera2DStage";
import { CameraProjectionGpuProvider } from "./CameraProjectionView";
import type { SharedPointPositionSnapshot } from "../../engine-gpu/sharedPointPositionBuffer";
import {
  MultimodalCanvasDockview,
  type MultimodalCanvasDockHandle,
} from "./MultimodalCanvasDockview";
import {
  DEFAULT_MULTIMODAL_DOCK_STATE,
  type MultimodalCanvasDockState,
} from "./multimodalCanvasDockLayout";
import { createLiveDraftPsrStore, type LiveDraftPsrStore } from "./liveDraftPsrStore";
import {
  orderCamerasByOrientation,
  partitionMultimodalAnnotations,
  resolveCamera2DOwnershipKind,
} from "./multimodalAnnotations";
import { isWorkbenchInteractionBlocked } from "../../state/workbenchInteractionGuards";
import { randomId } from "@/utils/id";
import type { ToolUnitId } from "@/constants/toolUnits";
import { lidarUnitMode } from "../../stage/lidarToolUnits";
import { toolUnitForGeometryType } from "../../stage/tools/toolUnits";
import { attributeSchemaForUnit, classesForUnit } from "../../state/useToolBindings";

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
  useLinkAnnotationTrack,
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
import {
  canEnableSplitView,
  getMultimodalActiveSurface,
  getMultimodalCameraRole,
  getSplitDisabledReason,
  isSameMultimodalCanvasView,
  resolveCanvasViewForLoadedFrame,
  type CanvasViewFrameContext,
  type MultimodalCanvasView,
  type SceneTemporalScope,
  type StickySceneTrack,
  type ThreeDTool,
  type Tool,
} from "@/pages/Workbench/state/useWorkbenchState";
import { ApiError } from "@/api/client";
import type {
  WorkbenchConfigPatch,
  WorkbenchLayoutPatch,
} from "@/pages/Workbench/state/useWorkbenchConfig";
import type {
  AnnotationResponse,
  Geometry,
  PointCloudCameraOut,
  PointMaskGeometry,
  SensorCalibration,
  SensorVisibility,
} from "@/types";
import type { PointCloudQualityConfig, PointCloudQualityIssue } from "@/api/pointCloudQuality";
import { usePointCloudQualityIssues } from "@/hooks/usePointCloudQuality";

import type { FloatingPanelBounds } from "../../shell/useDragMove";
import type { ThreeDSelectionCardModel } from "../../shell/selectionCard/ThreeDSelectionCardContent";
import type {
  Camera2DLinkable3DTrack,
  Camera2DOwnership,
} from "../../shell/selectionCard/Camera2DSelectionCardContent";
import type { MultimodalInspectorCamera } from "../../shell/Box3DMultiCameraMatrix";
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
import { projectPoints, type NormalizedBbox2D } from "./geometry/projection";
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
import { useCamera2DHistory } from "./useCamera2DHistory";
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
const VIEWPORT = "absolute inset-0";
const PLACING = "cursor-crosshair";
const CREATION_BLOCKED = "cursor-wait";
const BOX_SELECT_RECT =
  "absolute left-[var(--rect-l)] top-[var(--rect-t)] w-[var(--rect-w)] h-[var(--rect-h)] z-local-3 pointer-events-none border border-canvas-selection bg-canvas-selection/10 opacity-50";
const POINT_MASK_PATH_PREVIEW = "absolute inset-0 z-local-3 size-full pointer-events-none";
const BTN =
  "h-(--sc-ctrl-h-xs) appearance-none px-2.5 rounded-sm border border-border bg-background text-foreground cursor-pointer text-sm leading-none hover:border-strong hover:text-foreground disabled:text-muted-foreground/65 disabled:cursor-not-allowed disabled:opacity-65";
const MISMATCH_BANNER =
  "absolute top-[calc(var(--top-toolbar-height)+24px)] left-3 z-local-4 flex min-h-(--sc-ctrl-h-sm) flex-wrap items-center gap-2 max-w-[min(640px,calc(100%-24px))] px-2.5 text-status-caution text-sm bg-card border border-status-caution rounded-md shadow-sm";
const QUALITY_PANEL_WIDTH = 360;
import {
  CAMERA_STACK_VISIBLE,
  LIDAR_TOOL_UNIT,
  POINT_MASK_TOOL_UNIT,
  SEED_FALLBACK_RANGE_M,
  boxGeometryFromPsr,
  frontCameraForward,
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

export interface MultimodalWorkbenchBridge {
  cameras: readonly MultimodalInspectorCamera[];
  primarySceneTrackIds: ReadonlySet<string>;
  primaryTrackIds: ReadonlySet<string>;
  ownerSensorRoleByTrackId: ReadonlyMap<string, string | null>;
  liveDraftPsrStore: LiveDraftPsrStore;
  canSplitView: () => boolean;
  activateThreeD: () => void;
  cycleCamera: (dir: -1 | 1) => void;
  toggleSplit: () => void;
  cycleActiveGroup: () => void;
  openCamera2D: (role: string, annotationId?: string | null) => void;
  adoptProjection: (
    box3D: AnnotationResponse,
    cameraRole: string,
    projectedBbox: NormalizedBbox2D,
    existingMember: AnnotationResponse | null,
  ) => Promise<void>;
  confirmCalibration: (annotation: AnnotationResponse) => Promise<void>;
  updateVisibility: (annotation: AnnotationResponse, visibility: SensorVisibility) => Promise<void>;
  deleteCameraAnnotation: (annotationId: string) => Promise<void>;
  updateCameraAnnotation: (
    annotationId: string,
    before: AnnotationUpdatePayload,
    after: AnnotationUpdatePayload,
  ) => Promise<void>;
  startChangeCamera2DClass: (annotationId: string) => void;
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
  canvasView?: MultimodalCanvasView;
  onCanvasViewChange?: (view: MultimodalCanvasView) => void;
  tool?: Tool;
  onSetActiveClass?: (cls: string) => void;
  camera2DTemporalScope?: SceneTemporalScope;
  fitTick?: number;
  spacePan?: boolean;
  recentClasses?: string[];
  onRecordRecentClass?: (cls: string) => void;
  onReplaceSelected?: (ids: string[]) => void;
  onCursorMove?: (pt: { x: number; y: number } | null) => void;
  onMultimodalCameraRolesChange?: (roles: string[]) => void;
  onMultimodalBridgeChange?: (bridge: MultimodalWorkbenchBridge | null) => void;
  onOpenProjectToolSettings?: () => void;
}

const EMPTY_CAMERA_2D_ANNOTATIONS: readonly AnnotationResponse[] = [];
const NOOP_SET_ACTIVE_CLASS = () => {};
const NOOP_RECORD_RECENT_CLASS = () => {};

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
  canvasView: controlledCanvasView,
  onCanvasViewChange,
  tool = "select",
  onSetActiveClass,
  camera2DTemporalScope = "frame",
  fitTick = 0,
  spacePan = false,
  recentClasses = [],
  onRecordRecentClass,
  onReplaceSelected,
  onCursorMove,
  onMultimodalCameraRolesChange,
  onMultimodalBridgeChange,
  onOpenProjectToolSettings,
}: ThreeDWorkbenchProps) {
  const [uncontrolledCanvasView, setUncontrolledCanvasView] = useState<MultimodalCanvasView>({
    mode: "3d",
  });
  const canvasView = controlledCanvasView ?? uncontrolledCanvasView;
  const setCanvasView = onCanvasViewChange ?? setUncontrolledCanvasView;
  const canvasViewRef = useRef<MultimodalCanvasView>(canvasView);
  canvasViewRef.current = canvasView;
  const canvasDockRef = useRef<MultimodalCanvasDockHandle | null>(null);
  const [dockState, setDockState] = useState<MultimodalCanvasDockState>(
    DEFAULT_MULTIMODAL_DOCK_STATE,
  );
  const activeSurface = getMultimodalActiveSurface(canvasView);
  const activeCameraRole = getMultimodalCameraRole(canvasView);
  const isThreeDVisible = dockState.isThreeDVisible;
  const isThreeDSurfaceActive = activeSurface === "3d";
  const isCamera2DSurfaceActive = activeSurface === "camera-2d";
  const lastCameraRoleRef = useRef<string | null>(null);
  if (activeCameraRole) {
    lastCameraRoleRef.current = activeCameraRole;
  }
  const [viewportWidth, setViewportWidth] = useState<number>(() =>
    typeof window !== "undefined" ? window.innerWidth : 1440,
  );
  const [canvasWidth, setCanvasWidth] = useState<number>(0);
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onResize = () => setViewportWidth(window.innerWidth);
    onResize();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  const canSplit = canEnableSplitView(viewportWidth, canvasWidth);
  const splitDisabledReason = getSplitDisabledReason(viewportWidth, canvasWidth);
  const canSplitRef = useRef(canSplit);
  canSplitRef.current = canSplit;
  const clearSelectionIfIncompatibleForDockState = useCallback(
    (nextState: MultimodalCanvasDockState) => {
      const currentSelected = selectedIdsRef.current;
      if (currentSelected.length === 0) return;
      const hasIncompatible = currentSelected.some((id) => {
        const camAnn = allCameraAnnotationsRef.current.find((ann) => ann.id === id);
        if (camAnn) {
          return !camAnn.sensor_role || !nextState.visibleCameraRoles.has(camAnn.sensor_role);
        }
        return !nextState.isThreeDVisible;
      });
      if (hasIncompatible) {
        onSelectBox(null);
      }
    },
    [onSelectBox],
  );
  const handleDockStateChange = useCallback(
    (nextState: MultimodalCanvasDockState) => {
      setDockState(nextState);
      clearSelectionIfIncompatibleForDockState(nextState);
      if (!isSameMultimodalCanvasView(canvasViewRef.current, nextState.canvasView)) {
        setCanvasView(nextState.canvasView);
      }
    },
    [clearSelectionIfIncompatibleForDockState, setCanvasView],
  );
  const handleActivateThreeD = useCallback(() => {
    if (canvasDockRef.current) {
      canvasDockRef.current.activateThreeD();
      return;
    }
    if (canvasViewRef.current.mode !== "3d") {
      setCanvasView({ mode: "3d" });
    }
  }, [setCanvasView]);
  const handleOpenCamera2D = useCallback(
    (role: string, annotationId?: string | null) => {
      if (canvasDockRef.current) {
        canvasDockRef.current.openCamera(role, { split: false });
      } else {
        setCanvasView({ mode: "camera-2d", role });
      }
      if (annotationId) {
        if (onReplaceSelected) onReplaceSelected([annotationId]);
        else onSelectBox(annotationId);
      }
    },
    [onReplaceSelected, onSelectBox, setCanvasView],
  );
  const [threeDPortalHost] = useState<HTMLDivElement>(() => {
    const el = document.createElement("div");
    el.className = "relative flex h-full min-h-0 flex-1 flex-col";
    return el;
  });
  const [plainThreeDSlot, setPlainThreeDSlot] = useState<HTMLDivElement | null>(null);
  const [dockThreeDSlot, setDockThreeDSlot] = useState<HTMLDivElement | null>(null);
  const [viewportWrapEl, setViewportWrapEl] = useState<HTMLDivElement | null>(null);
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
    if (!readOnly || !isThreeDSurfaceActive) return;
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
  }, [handlePlaybackActiveChange, isThreeDSurfaceActive, playbackActive, readOnly]);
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
  const setViewportWrapRef = useCallback((node: HTMLDivElement | null) => {
    viewportWrapRef.current = node;
    setViewportWrapEl(node);
  }, []);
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
  const [calibrationSheetOpen, setCalibrationSheetOpen] = useState(false);
  const [calibrationCameraRole, setCalibrationCameraRole] = useState<string | null>(null);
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

  const annotationsQuery = useAnnotations(effectiveTaskId ?? undefined, null, true, {
    includeCameraMembers: true,
  });
  const partitionedAnnotations = useMemo(
    () => partitionMultimodalAnnotations(annotationsQuery.data ?? []),
    [annotationsQuery.data],
  );
  const annotations = annotationsQuery.data ? partitionedAnnotations.primaryAnnotations : undefined;
  const allCameraAnnotations = partitionedAnnotations.cameraAnnotations;
  const allCameraAnnotationsRef = useRef<readonly AnnotationResponse[]>(allCameraAnnotations);
  allCameraAnnotationsRef.current = allCameraAnnotations;
  const selectedIdsRef = useRef(selectedIds);
  selectedIdsRef.current = selectedIds;
  const cameraAnnotationsByRole = partitionedAnnotations.cameraAnnotationsByRole;
  const cameraAnnotationCountsByRole = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const [role, list] of Object.entries(cameraAnnotationsByRole)) {
      counts[role] = list.length;
    }
    return counts;
  }, [cameraAnnotationsByRole]);
  const updateAnnotation = useUpdateAnnotation(taskId ?? undefined, undefined, undefined, null, {
    includeCameraMembers: true,
  });
  const deleteAnnotation = useDeleteAnnotation(taskId ?? undefined, null, {
    includeCameraMembers: true,
  });
  const createAnnotation = useCreateAnnotation(taskId ?? undefined, null, {
    includeCameraMembers: true,
  });
  const linkAnnotationTrack = useLinkAnnotationTrack(taskId ?? undefined, null, {
    includeCameraMembers: true,
  });
  const history = useThreeDHistory(taskId, {
    createAnnotation,
    deleteAnnotation,
    updateAnnotation,
  });
  const getLatestCameraAnnotation = useCallback(
    (annotationId: string) =>
      allCameraAnnotationsRef.current.find((ann) => ann.id === annotationId),
    [],
  );
  const handleCamera2DIdRemapped = useCallback(
    (previousId: string, nextId: string) => {
      const current = selectedIdsRef.current;
      if (!current.includes(previousId)) return;
      const mapped = current.map((id) => (id === previousId ? nextId : id));
      if (onReplaceSelected) onReplaceSelected(mapped);
      else onSelectBox(nextId);
    },
    [onReplaceSelected, onSelectBox],
  );
  const camera2DHistory = useCamera2DHistory(
    taskId,
    {
      createAnnotation,
      updateAnnotation,
      deleteAnnotation,
      linkAnnotationTrack,
    },
    {
      getLatestAnnotation: getLatestCameraAnnotation,
      onAnnotationIdRemapped: handleCamera2DIdRemapped,
    },
  );
  const clipboardRef = useRef<ClipboardBox3D | null>(null);
  const pasteCountRef = useRef(0);
  const annotationsRef = useRef<typeof annotations>(annotations);
  annotationsRef.current = annotations;
  const { canUndo, canRedo, commit: commitHistory, undo, redo } = history;
  const {
    canUndo: canUndoCamera2D,
    canRedo: canRedoCamera2D,
    undo: undoCamera2D,
    redo: redoCamera2D,
  } = camera2DHistory;
  const commitHistoryRef = useRef(commitHistory);
  commitHistoryRef.current = commitHistory;
  useEffect(() => {
    if (!onHistoryBridgeChange) return;
    if (isThreeDSurfaceActive) {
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
    } else {
      onHistoryBridgeChange({
        canUndo: !readOnly && canUndoCamera2D,
        canRedo: !readOnly && canRedoCamera2D,
        undo: () => {
          if (!writeAllowedRef.current) return;
          void undoCamera2D();
        },
        redo: () => {
          if (!writeAllowedRef.current) return;
          void redoCamera2D();
        },
      });
    }
    return () => onHistoryBridgeChange(null);
  }, [
    canRedo,
    canRedoCamera2D,
    canUndo,
    canUndoCamera2D,
    isThreeDSurfaceActive,
    onHistoryBridgeChange,
    readOnly,
    redo,
    redoCamera2D,
    undo,
    undoCamera2D,
  ]);

  const { id: routeProjectId } = useParams<{ id: string }>();
  const resolvedProjectId = routeProjectId ?? "";
  const { data: project } = useProject(resolvedProjectId);
  const inScene = Boolean(
    project?.scene_mode && manifest?.scene_id && manifest.frame_index != null,
  );
  const boxMode = lidarUnitMode(project?.tool_bindings, "lidar_box_3d", inScene);
  const boxScope = boxMode === "both" ? temporalScope : boxMode;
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
  } = useCameraPanels({ cameraPanels, onWorkbenchLayoutChange, viewportWrapRef: viewportRef });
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
    const wrap = viewportWrapEl ?? viewportWrapRef.current;
    if (!wrap) return;
    const syncCanvasWidth = () => {
      const measured = Math.round(wrap.getBoundingClientRect().width);
      setCanvasWidth((prev) => (prev === measured ? prev : measured));
    };
    syncCanvasWidth();
    window.addEventListener("resize", syncCanvasWidth);
    if (typeof ResizeObserver === "undefined") {
      return () => window.removeEventListener("resize", syncCanvasWidth);
    }
    const observer = new ResizeObserver(syncCanvasWidth);
    observer.observe(wrap);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", syncCanvasWidth);
    };
  }, [dockLayout?.layoutKey, viewportWrapEl]);

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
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

  const liveDraftPsrStore = useMemo(() => createLiveDraftPsrStore(), []);
  const [draftPsr, setDraftPsrRaw] = useState<{
    id: string;
    psr: Psr;
    source: "gizmo" | "triview";
  } | null>(null);
  const setDraftPsr = useCallback(
    (next: SetStateAction<{ id: string; psr: Psr; source: "gizmo" | "triview" } | null>) => {
      if (typeof next === "function") {
        setDraftPsrRaw((prev) => {
          const resolved = next(prev);
          queueMicrotask(() => {
            liveDraftPsrStore.set(resolved ? { id: resolved.id, psr: resolved.psr } : null);
          });
          return resolved;
        });
        return;
      }
      liveDraftPsrStore.set(next ? { id: next.id, psr: next.psr } : null);
      setDraftPsrRaw(next);
    },
    [liveDraftPsrStore],
  );
  const sceneDraftPsr = draftPsr?.source === "triview" ? draftPsr : null;
  const trackSceneKey = displayManifest?.scene_id ?? manifest?.scene_id ?? taskId ?? "";

  const stableTrackNumbers = useMemo(() => {
    if (trackRegistryRef.current.sceneKey !== trackSceneKey) {
      trackRegistryRef.current = { sceneKey: trackSceneKey, map: new Map() };
    }
    const frameTrackIds = [
      ...(annotations ?? [])
        .filter((a) => !a.is_hidden && a.geometry?.type === "box_3d" && a.track_id)
        .map((a) => a.track_id as string),
      ...allCameraAnnotations.filter((a) => a.track_id).map((a) => a.track_id as string),
    ];
    return syncStableSceneTrackNumbers(trackRegistryRef.current.map, sceneTracks, frameTrackIds);
  }, [allCameraAnnotations, annotations, sceneTracks, trackSceneKey]);

  const committedBoxes = useMemo<SceneBox[]>(() => {
    const trackContent = workbenchCommon.labelContent.track;
    const labelVisibility = workbenchCommon.labelVisibility;
    const trackNumbers = stableTrackNumbers;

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
        center: g.center as [number, number, number],
        size: g.size.map((v) => Math.abs(v)) as [number, number, number],
        rotation: g.rotation as [number, number, number],
        color: resolveObjectColorForCanvas(a.track_id ?? a.id, a.class_name, objectColorState),
        selected,
        label,
      });
    }
    return list;
  }, [
    annotations,
    objectColorState,
    stableTrackNumbers,
    selectedIdSet,
    workbenchCommon.labelContent.track,
    workbenchCommon.labelVisibility,
  ]);

  const sceneBoxes = useMemo<SceneBox[]>(() => {
    if (!sceneDraftPsr) return committedBoxes;
    return committedBoxes.map((box) =>
      box.id === sceneDraftPsr.id
        ? {
            ...box,
            center: [
              sceneDraftPsr.psr.center[0],
              sceneDraftPsr.psr.center[1],
              sceneDraftPsr.psr.center[2],
            ],
            size: [
              Math.abs(sceneDraftPsr.psr.size[0]),
              Math.abs(sceneDraftPsr.psr.size[1]),
              Math.abs(sceneDraftPsr.psr.size[2]),
            ],
            rotation: [
              sceneDraftPsr.psr.rotation[0],
              sceneDraftPsr.psr.rotation[1],
              sceneDraftPsr.psr.rotation[2],
            ],
          }
        : box,
    );
  }, [committedBoxes, sceneDraftPsr]);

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
      if (issue.locator.camera) {
        handleOpenCamera2D(issue.locator.camera);
      }
    },
    [handleOpenCamera2D, onWorkbenchConfigChange],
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
      if (match) {
        onSelectBox(match.id);
        return true;
      }
      const cameraMatch =
        allCameraAnnotations.find(
          (ann) =>
            ann.track_id === targetTrackId &&
            (!activeCameraRole || ann.sensor_role === activeCameraRole),
        ) ?? allCameraAnnotations.find((ann) => ann.track_id === targetTrackId);
      if (cameraMatch?.sensor_role) {
        handleOpenCamera2D(cameraMatch.sensor_role, cameraMatch.id);
        return true;
      }
      return false;
    },
    [activeCameraRole, allCameraAnnotations, annotations, handleOpenCamera2D, onSelectBox],
  );
  useEffect(() => {
    const pending = pendingTimelineSelectionRef.current;
    if (!pending || pending.taskId !== taskId || !annotations) return;
    pendingTimelineSelectionRef.current = null;
    if (
      pending.annotationId &&
      (annotations.some((annotation) => annotation.id === pending.annotationId) ||
        allCameraAnnotations.some((annotation) => annotation.id === pending.annotationId))
    ) {
      onSelectBox(pending.annotationId);
    } else if (pending.trackId) {
      const matched = annotations.find((annotation) => annotation.track_id === pending.trackId);
      if (matched) {
        onSelectBox(matched.id);
      } else {
        const matchedCamera =
          allCameraAnnotations.find(
            (annotation) =>
              annotation.track_id === pending.trackId &&
              (!activeCameraRole || annotation.sensor_role === activeCameraRole),
          ) ?? allCameraAnnotations.find((annotation) => annotation.track_id === pending.trackId);
        if (matchedCamera) onSelectBox(matchedCamera.id);
      }
    }
    const qualityIssue = pendingQualityLocatorRef.current;
    if (qualityIssue?.locator.task_id === taskId) {
      pendingQualityLocatorRef.current = null;
      applyQualityLocatorView(qualityIssue);
    }
  }, [
    activeCameraRole,
    allCameraAnnotations,
    annotations,
    applyQualityLocatorView,
    onSelectBox,
    taskId,
  ]);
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

  const handleTransformPreview = useCallback(
    (id: string, psr: BoxPsr) => {
      if (!writeAllowedRef.current) return;
      fitRequestRef.current = null;
      setForm(psrToForm(psr));
      setDraftPsr({ id, psr, source: "gizmo" });
    },
    [setDraftPsr],
  );

  const handleTransformCommit = useCallback(
    (id: string, psr: BoxPsr) => {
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
    },
    [setDraftPsr],
  );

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
    paused: !isThreeDVisible,
    keyboardEnabled: isThreeDSurfaceActive,
    pointCloudUrl: displayManifest?.point_cloud_url ?? undefined,
    pointCloudFormat: displayManifest?.point_cloud_format as
      | "pcd"
      | "ply"
      | "las"
      | "laz"
      | "bin"
      | undefined,
    binLayout: displayManifest?.bin_layout as
      | "xyz_f32"
      | "xyzi_f32"
      | "xyzir_f32"
      | "xyzrgb_f32"
      | null
      | undefined,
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
    selectedPsrEditable: selectedPsrEditable && threeDTool === "select",
    pointcloudCamera,
    onWorkbenchLayoutChange,
    onViewModeChange: setPointCloudViewMode,
    onTransformPreview: handleTransformPreview,
    onTransformCommit: handleTransformCommit,
    onGeometryPainted: handleGeometryPainted,
    onTransformModeChange: setTransformMode,
  });

  const handleThreeDViewportResize = useCallback(() => {
    sceneRef.current?.resize();
  }, []);
  useLayoutEffect(() => {
    sceneRef.current?.resize();
  }, [dockState.groupCount, isThreeDVisible]);

  const activePointCloudUrl = displayManifest?.point_cloud_url ?? null;
  const pointCloudReadyForDisplay =
    !!stats &&
    !pointCloudLoading &&
    !!activePointCloudUrl &&
    loadedPointCloudUrl === activePointCloudUrl &&
    displayManifest?.task_id === effectiveTaskId;
  const pointCloudReadyForTool = pointCloudReadyForDisplay && effectiveTaskId === taskId;
  useEffect(() => {
    if (taskId && stats && !pointCloudLoading && loadedPointCloudUrl === activePointCloudUrl) {
      markWorkbenchPrimaryAssetReady(taskId);
    }
  }, [taskId, stats, pointCloudLoading, loadedPointCloudUrl, activePointCloudUrl]);

  useEffect(() => {
    if (!inScene || readOnly || !isThreeDSurfaceActive) return;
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
    inScene,
    isThreeDSurfaceActive,
    readOnly,
    selectedId,
    onCrossFramePropagate,
    onCrossFramePropagateBatch,
    onOpenTrackWorkbench,
    pushToast,
  ]);

  const measurementDraftSummary = useMemo(
    () => (measurementDraft.length > 0 ? summarizeMeasurement(measurementDraft) : null),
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
    setMeasurementDraft([]);
    setCompletedMeasurements([]);
    measurementIdRef.current = 0;
    setPointMaskPolygonPoints([]);
    setPointMaskCursor(null);
    setPointCloudViewMode("orbit");
    setCamera2DClassPickerTarget(null);
    setDraftPsr(null);
  }, [setDraftPsr, taskId]);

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
    if (threeDTool !== "box") return;
    boxCreationRevisionRef.current += 1;
    boxCreationInFlightRef.current = false;
    setBoxCreationSaving(false);
    setBoxCreationIssue(null);
    onSetThreeDTool("select");
  }, [boxClasses.length, onSetThreeDTool, readOnly, threeDTool]);

  useEffect(() => {
    if (canPlacePointMask) return;
    if (threeDTool !== "point-mask") return;
    setPointMaskPolygonPoints([]);
    setPointMaskCursor(null);
    onSetThreeDTool("select");
  }, [canPlacePointMask, onSetThreeDTool, threeDTool]);

  useEffect(() => {
    if (!isThreeDSurfaceActive) return;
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
        if (threeDTool !== "select" || boxCreationIssue) {
          e.preventDefault();
          setPointMaskPolygonPoints([]);
          setPointMaskCursor(null);
          setMeasurementDraft([]);
          setBoxCreationIssue(null);
          onSetThreeDTool("select");
        }
      } else if (!e.altKey && (e.key === "v" || e.key === "V")) {
        setPointMaskPolygonPoints([]);
        setPointMaskCursor(null);
        setMeasurementDraft([]);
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
    isThreeDSurfaceActive,
    measurementDraft.length,
    measuring,
    onSetThreeDTool,
    pointMaskPolygonMode,
    pointMaskPolygonPoints.length,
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
    if (!isThreeDSurfaceActive || !selectedId || !selectedPsrEditable) return;
    const onKey = (e: KeyboardEvent) => {
      if (isWorkbenchInteractionBlocked(e)) return;
      if (e.ctrlKey || e.metaKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      const key = e.key.toLowerCase();
      if (key === "f" && e.shiftKey && !e.altKey) {
        e.preventDefault();
        handleFlipHeading();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isThreeDSurfaceActive, selectedId, selectedPsrEditable, handleFlipHeading]);

  useEffect(() => {
    if (!isThreeDSurfaceActive || readOnly || (selectedIds.length === 0 && !selectedId)) return;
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
  }, [
    isThreeDSurfaceActive,
    readOnly,
    selectedIds.length,
    selectedId,
    editableSelectedAnnotations,
    handleDeleteSelected,
  ]);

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
      const sticky =
        boxScope === "track" && activeStickyTrack && !activeStickyTrack.ownerSensorRole
          ? activeStickyTrack
          : null;
      const finalPayload: AnnotationPayload = {
        ...payload,
        ...(sticky ? { class_name: sticky.className, track_id: sticky.trackId } : {}),
        temporal_scope: boxScope,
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
    [activeStickyTrack, boxScope, createAnnotation, history, onSelectBox, taskId],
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
      const payload = {
        ...pasteOffsetPayload(clip, [offset, offset, 0]),
        temporal_scope: boxScope,
      };
      createAnnotation.mutate(payload, {
        onSuccess: (created) => {
          history.push({ kind: "create", annotationId: created.id, payload });
          onSelectBox(created.id);
        },
      });
    },
    [readOnly, boxScope, createAnnotation, history, onSelectBox],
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
      if (
        t &&
        (t.tagName === "INPUT" ||
          t.tagName === "TEXTAREA" ||
          t.tagName === "SELECT" ||
          t.isContentEditable)
      ) {
        return;
      }
      const key = e.key.toLowerCase();
      if (key === "z" || key === "y") {
        if (!writeAllowedRef.current) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        if (isThreeDSurfaceActive) {
          fitRequestRef.current = null;
          if (key === "z" && !e.shiftKey) {
            void history.undo();
          } else {
            void history.redo();
          }
        } else {
          if (key === "z" && !e.shiftKey) {
            void camera2DHistory.undo();
          } else {
            void camera2DHistory.redo();
          }
        }
        return;
      }
      if (!isThreeDSurfaceActive) return;
      if (!["c", "v", "d"].includes(key)) return;
      if (key !== "c" && !writeAllowedRef.current) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (key === "c") {
        copySelected();
      } else if (key === "v") {
        pasteClipboard();
      } else if (key === "d") {
        duplicateSelected();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [
    camera2DHistory,
    copySelected,
    duplicateSelected,
    history,
    isThreeDSurfaceActive,
    pasteClipboard,
  ]);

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
    const hasClipboard = clipboardRef.current != null;
    if (ctxTargetId) {
      const ann = (annotations ?? []).find((a) => a.id === ctxTargetId);
      return buildThreeDBoxContextMenuItems({
        readOnly,
        locked: !!ann?.is_locked,
        hidden: !!ann?.is_hidden,
        hasClipboard,
        canPropagate: inScene,
        canInterpolate: inScene && ann?.track_id != null,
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
      canPropagate: inScene,
      onPropagateBatchNext: () => onCrossFramePropagateBatch("next"),
      onPropagateBatchPrev: () => onCrossFramePropagateBatch("prev"),
      onPaste: pasteClipboard,
    });
  }, [
    contextMenu.open,
    contextMenu.x,
    contextMenu.y,
    ctxTargetId,
    inScene,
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
  const orderedCameras = useMemo(() => orderCamerasByOrientation(cameras), [cameras]);
  const hasCameras = orderedCameras.length > 0;
  const isFrameLoaded = Boolean(
    effectiveTaskId && !isLoading && displayManifest?.task_id === effectiveTaskId,
  );
  const canvasDockContextKey = displayManifest?.scene_id
    ? `scene:${displayManifest.scene_id}`
    : `project:${resolvedProjectId || "default"}`;

  useEffect(() => {
    if (!hasCameras) {
      setDockState(DEFAULT_MULTIMODAL_DOCK_STATE);
    }
  }, [hasCameras]);

  useLayoutEffect(() => {
    const target = hasCameras ? dockThreeDSlot : plainThreeDSlot;
    if (target && threeDPortalHost.parentElement !== target) {
      target.appendChild(threeDPortalHost);
      sceneRef.current?.resize();
    }
  }, [dockThreeDSlot, hasCameras, plainThreeDSlot, threeDPortalHost]);

  const resolvePreferredCameraRole = useCallback(() => {
    const remembered = lastCameraRoleRef.current;
    if (remembered && orderedCameras.some((cam) => cam.role === remembered)) {
      return remembered;
    }
    return orderedCameras[0]?.role ?? null;
  }, [orderedCameras]);
  const handleToggleSplitView = useCallback(() => {
    canvasDockRef.current?.toggleSplit(resolvePreferredCameraRole());
  }, [resolvePreferredCameraRole]);
  const handleEnterSplitCamera = useCallback((role: string) => {
    canvasDockRef.current?.openCamera(role, { split: "right" });
  }, []);
  const handleCycleCamera = useCallback((dir: -1 | 1) => {
    canvasDockRef.current?.cycleCamera(dir);
  }, []);
  const handleCycleActiveGroup = useCallback(() => {
    canvasDockRef.current?.cycleActiveGroup();
  }, []);
  useEffect(() => {
    onMultimodalCameraRolesChange?.(orderedCameras.map((cam) => cam.role));
  }, [onMultimodalCameraRolesChange, orderedCameras]);
  const lastCanvasViewContextRef = useRef<CanvasViewFrameContext | null>(null);
  const lastMissingCameraToastKeyRef = useRef<string | null>(null);
  const handleMissingCameraFallback = useCallback(
    (missingRole: string, message: string) => {
      const toastKey = `${effectiveTaskId ?? ""}:${missingRole}`;
      if (lastMissingCameraToastKeyRef.current !== toastKey) {
        lastMissingCameraToastKeyRef.current = toastKey;
        pushToast({ msg: message, kind: "warning" });
      }
    },
    [effectiveTaskId, pushToast],
  );
  useEffect(() => {
    if (!effectiveTaskId || !isFrameLoaded) return;
    const currentSceneId = displayManifest?.scene_id ?? null;
    if (hasCameras) {
      lastCanvasViewContextRef.current = {
        taskId: effectiveTaskId,
        sceneId: currentSceneId,
      };
      return;
    }
    const transition = resolveCanvasViewForLoadedFrame({
      canvasView,
      previousContext: lastCanvasViewContextRef.current,
      currentTaskId: effectiveTaskId,
      currentSceneId,
      availableCameraRoles: [],
    });
    lastCanvasViewContextRef.current = {
      taskId: effectiveTaskId,
      sceneId: currentSceneId,
    };
    if (transition.kind === "reset-context") {
      lastMissingCameraToastKeyRef.current = null;
      clearSelectionIfIncompatibleForDockState(DEFAULT_MULTIMODAL_DOCK_STATE);
      setCanvasView(transition.nextView);
      return;
    }
    if (transition.kind === "fallback-missing-camera") {
      handleMissingCameraFallback(transition.missingRole, transition.message);
      clearSelectionIfIncompatibleForDockState(DEFAULT_MULTIMODAL_DOCK_STATE);
      setCanvasView(transition.nextView);
      return;
    }
    lastMissingCameraToastKeyRef.current = null;
  }, [
    canvasView,
    clearSelectionIfIncompatibleForDockState,
    displayManifest?.scene_id,
    effectiveTaskId,
    handleMissingCameraFallback,
    hasCameras,
    isFrameLoaded,
    setCanvasView,
  ]);
  const handleSelectProjectedBox = useCallback(
    (id: string) => {
      handleActivateThreeD();
      if (onReplaceSelected) onReplaceSelected([id]);
      else onSelectBox(id);
    },
    [handleActivateThreeD, onReplaceSelected, onSelectBox],
  );
  const handleCamera2DSelectIds = useCallback(
    (ids: string[]) => {
      if (onReplaceSelected) onReplaceSelected(ids);
      else onSelectBox(ids[ids.length - 1] ?? null);
    },
    [onReplaceSelected, onSelectBox],
  );
  const effectiveCalibrationRole = calibrationCameraRole ?? activeCameraRole;
  const activeCameraCalibrationSource = useMemo(
    () =>
      effectiveCalibrationRole
        ? (manifest?.cameras.find((camera) => camera.role === effectiveCalibrationRole) ?? null)
        : null,
    [effectiveCalibrationRole, manifest?.cameras],
  );
  const visibleCameraRolesRef = useRef<ReadonlySet<string>>(new Set());
  const visibleCameraRoles = useMemo(() => {
    const roles = new Set<string>();
    for (const role of dockState.visibleCameraRoles) roles.add(role);
    const dockedVisible =
      cameraPresentation === "docked" && Boolean(dockLayout?.panelVisible["camera-view"]);
    const floatingVisible =
      isThreeDVisible && cameraPresentation === "floating" && (dockLayout?.cameraVisible ?? true);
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
    dockState.visibleCameraRoles,
    isThreeDVisible,
  ]);
  useEffect(() => {
    const scene = sceneRef.current;
    if (!scene) return;
    const fwd = frontCameraForward(cameras);
    scene.setViewForward(fwd?.[0] ?? 0, fwd?.[1] ?? 1);
  }, [cameras]);
  useEffect(() => {
    if (!effectiveCalibrationRole) {
      setCalibrationSheetOpen(false);
    }
  }, [effectiveCalibrationRole]);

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
    fitBox: { size: handleFitSize, bottom: handleFitBottom, size_and_bottom: handleFitDefault },
    selectedTrackId,
    playbackTrackId,
    setDraftPsr,
    setForm,
    updateAnnotationWithHistory,
    onToggleTriView: dockLayout ? () => dockLayout.commands.toggle("tri-view") : undefined,
    keyboardEnabled: isThreeDSurfaceActive,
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
  const [sharedPointSnapshot, setSharedPointSnapshot] =
    useState<SharedPointPositionSnapshot | null>(null);
  const [pointCloudRevision, setPointCloudRevision] = useState(0);
  const lastCommittedPointCloudRef = useRef<{
    scene: PointCloudScene | null;
    revision: number;
  }>({ scene: null, revision: -1 });
  useEffect(() => {
    const scene = sceneRef.current;
    if (!scene) {
      setSharedPointSnapshot(null);
      if (lastCommittedPointCloudRef.current.scene !== null) {
        lastCommittedPointCloudRef.current = { scene: null, revision: -1 };
        setPointCloudRevision((prev) => prev + 1);
      }
      return;
    }
    const syncSharedSnapshot = () => {
      const next = scene.getSharedPointPositionSnapshot();
      setSharedPointSnapshot((prev) =>
        prev?.buffer === next?.buffer &&
        prev?.generation === next?.generation &&
        prev?.pointCount === next?.pointCount
          ? prev
          : next,
      );
    };
    const syncPointCloudCommit = () => {
      const revision = scene.getPointCloudCommitRevision();
      if (
        lastCommittedPointCloudRef.current.scene === scene &&
        lastCommittedPointCloudRef.current.revision === revision
      ) {
        return;
      }
      lastCommittedPointCloudRef.current = { scene, revision };
      setPointCloudRevision((prev) => prev + 1);
    };
    syncSharedSnapshot();
    syncPointCloudCommit();
    const unsubShared = scene.subscribeSharedPointPositions(syncSharedSnapshot);
    const unsubCommit = scene.subscribePointCloudCommit(syncPointCloudCommit);
    return () => {
      unsubShared();
      unsubCommit();
    };
  }, [stats, rendererStatus?.actualBackend, loadedPointCloudUrl]);

  const getCamera2DPointPositions = useCallback(
    () => sceneRef.current?.getPointPositions() ?? null,
    [],
  );
  const showCameraPoints = depthOn || cameraPointDensity > 0;
  const getPointPositions = useMemo(() => {
    const scene = sceneRef.current;
    if (
      pointCloudRevision < 0 ||
      !showCameraPoints ||
      !stats ||
      !scene ||
      scene.isPointWriteBlocked() ||
      scene.getPointVersion() === null
    ) {
      return;
    }
    return () => scene.getPointPositions() ?? new Float32Array(0);
  }, [pointCloudRevision, showCameraPoints, stats]);
  const cameraProjectionGpuContext = useMemo(
    () => ({
      sharedPointSnapshot,
      liveDraftPsrStore,
    }),
    [liveDraftPsrStore, sharedPointSnapshot],
  );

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
    [selectedId, selectedAnn?.geometry, axisConvention, setDraftPsr, updateAnnotationWithHistory],
  );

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

  const [camera2DClassPickerTarget, setCamera2DClassPickerTarget] = useState<{
    annotationId: string;
    anchor: { left: number; top: number };
  } | null>(null);

  const primarySceneTrackIds = useMemo(() => {
    const ids = new Set<string>();
    for (const ann of annotations ?? []) {
      if (ann.scene_track_id) ids.add(ann.scene_track_id);
    }
    return ids;
  }, [annotations]);

  const primaryTrackIds = useMemo(() => {
    const ids = new Set<string>();
    for (const ann of annotations ?? []) {
      if (ann.track_id) ids.add(ann.track_id);
    }
    for (const track of sceneTimelineSnapshot?.tracks ?? []) {
      if (track.owner_sensor_role == null) ids.add(track.track_id);
    }
    return ids;
  }, [annotations, sceneTimelineSnapshot?.tracks]);

  const ownerSensorRoleByTrackId = useMemo(() => {
    const map = new Map<string, string | null>();
    for (const track of sceneTimelineSnapshot?.tracks ?? []) {
      map.set(track.track_id, track.owner_sensor_role ?? null);
    }
    for (const ann of annotations ?? []) {
      if (ann.track_id && !map.has(ann.track_id)) {
        map.set(ann.track_id, null);
      }
    }
    return map;
  }, [annotations, sceneTimelineSnapshot?.tracks]);

  const selectedCameraAnn = useMemo<AnnotationResponse | null>(() => {
    if (!selectedId || selectedIds.length > 1) return null;
    return allCameraAnnotations.find((ann) => ann.id === selectedId) ?? null;
  }, [allCameraAnnotations, selectedId, selectedIds.length]);

  const cameraNameByRole = useMemo(() => {
    const map = new Map<string, string>();
    for (const cam of cameras) {
      map.set(cam.role, cam.name);
    }
    return map;
  }, [cameras]);

  const available3DTracks = useMemo<Camera2DLinkable3DTrack[]>(() => {
    const seen = new Set<string>();
    const list: Camera2DLinkable3DTrack[] = [];
    for (const ann of annotations ?? []) {
      if (ann.is_active === false || ann.geometry?.type !== "box_3d" || !ann.scene_track_id) {
        continue;
      }
      if (seen.has(ann.scene_track_id)) continue;
      seen.add(ann.scene_track_id);
      list.push({
        sceneTrackId: ann.scene_track_id,
        trackId: ann.track_id ?? null,
        trackNumber: ann.track_id ? (stableTrackNumbers.get(ann.track_id) ?? null) : null,
        className: ann.class_name,
        annotationId: ann.id,
      });
    }
    return list;
  }, [annotations, stableTrackNumbers]);

  const selectedCameraOwnership = useMemo<Camera2DOwnership | null>(() => {
    if (!selectedCameraAnn) return null;
    const kind = resolveCamera2DOwnershipKind(
      selectedCameraAnn,
      primarySceneTrackIds,
      primaryTrackIds,
      ownerSensorRoleByTrackId,
    );
    if (kind === "standalone-frame") return { kind: "standalone-frame" };
    const trackId = selectedCameraAnn.track_id ?? null;
    const trackNumber = trackId ? (stableTrackNumbers.get(trackId) ?? null) : null;
    return { kind, trackNumber, trackId };
  }, [
    ownerSensorRoleByTrackId,
    primarySceneTrackIds,
    primaryTrackIds,
    selectedCameraAnn,
    stableTrackNumbers,
  ]);

  const selectedCameraAttributeSchema = useMemo(() => {
    if (!selectedCameraAnn) return undefined;
    const unitId = (selectedCameraAnn.tool_unit_id ??
      toolUnitForGeometryType(selectedCameraAnn.geometry.type)) as ToolUnitId;
    return attributeSchemaForUnit(toolBindings, unitId);
  }, [selectedCameraAnn, toolBindings]);

  const handleUpdateCameraAnnotationWithHistory = useCallback(
    async (
      annotationId: string,
      before: AnnotationUpdatePayload,
      after: AnnotationUpdatePayload,
    ) => {
      if (readOnly || !taskId) return;
      const target = allCameraAnnotationsRef.current.find((ann) => ann.id === annotationId);
      if (!target) return;
      if (target.is_locked && after.is_locked === undefined && after.is_hidden === undefined) {
        return;
      }
      try {
        await updateAnnotation.mutateAsync({
          annotationId,
          payload: after,
          etag: target.version != null ? String(target.version) : undefined,
        });
        camera2DHistory.push({
          kind: "update",
          annotationId,
          before,
          after,
        });
      } catch (err) {
        pushToast({ msg: "更新 2D 相机标注失败", sub: String(err), kind: "error" });
      }
    },
    [camera2DHistory, pushToast, readOnly, taskId, updateAnnotation],
  );

  const handleDeleteCameraAnnotationWithHistory = useCallback(
    async (annotationId: string) => {
      if (readOnly || !taskId) return;
      const target = allCameraAnnotationsRef.current.find((ann) => ann.id === annotationId);
      if (!target || target.is_locked) return;
      const ownership = resolveCamera2DOwnershipKind(
        target,
        primarySceneTrackIds,
        primaryTrackIds,
        ownerSensorRoleByTrackId,
      );
      try {
        await deleteAnnotation.mutateAsync(annotationId);
        camera2DHistory.push({
          kind: "delete",
          annotation: target,
          ownership,
        });
        if (selectedIdsRef.current.includes(annotationId)) {
          const next = selectedIdsRef.current.filter((id) => id !== annotationId);
          if (onReplaceSelected) onReplaceSelected(next);
          else onSelectBox(null);
        }
      } catch (err) {
        pushToast({ msg: "删除 2D 相机标注失败", sub: String(err), kind: "error" });
      }
    },
    [
      camera2DHistory,
      deleteAnnotation,
      onReplaceSelected,
      onSelectBox,
      ownerSensorRoleByTrackId,
      primarySceneTrackIds,
      primaryTrackIds,
      pushToast,
      readOnly,
      taskId,
    ],
  );

  const handleConfirmCameraCalibration = useCallback(
    async (annotation: AnnotationResponse) => {
      if (readOnly || !taskId) return;
      const latest =
        allCameraAnnotationsRef.current.find((ann) => ann.id === annotation.id) ?? annotation;
      if (latest.is_locked) return;
      try {
        await updateAnnotation.mutateAsync({
          annotationId: latest.id,
          payload: { confirm_calibration: true },
          etag: latest.version != null ? String(latest.version) : undefined,
        });
        camera2DHistory.push({
          kind: "update",
          annotationId: latest.id,
          before: {},
          after: { confirm_calibration: true },
        });
      } catch (err) {
        pushToast({ msg: "重新确认标定失败", sub: String(err), kind: "error" });
      }
    },
    [camera2DHistory, pushToast, readOnly, taskId, updateAnnotation],
  );

  const handleUpdateCameraVisibility = useCallback(
    async (annotation: AnnotationResponse, visibility: SensorVisibility) => {
      if (readOnly || !taskId) return;
      const latest =
        allCameraAnnotationsRef.current.find((ann) => ann.id === annotation.id) ?? annotation;
      if (latest.is_locked) return;
      const beforeVis: SensorVisibility = latest.sensor_visibility ?? "visible";
      if (beforeVis === visibility) return;
      await handleUpdateCameraAnnotationWithHistory(
        latest.id,
        { sensor_visibility: beforeVis },
        { sensor_visibility: visibility },
      );
    },
    [handleUpdateCameraAnnotationWithHistory, readOnly, taskId],
  );

  const handleLinkCameraTrack = useCallback(
    async (annotation: AnnotationResponse, targetSceneTrackId: string | null) => {
      if (readOnly || !taskId) return;
      const latest =
        allCameraAnnotationsRef.current.find((ann) => ann.id === annotation.id) ?? annotation;
      if (latest.is_locked) return;
      const ownership = resolveCamera2DOwnershipKind(
        latest,
        primarySceneTrackIds,
        primaryTrackIds,
        ownerSensorRoleByTrackId,
      );
      const beforeSceneTrackId = ownership === "linked-3d" ? (latest.scene_track_id ?? null) : null;
      if (beforeSceneTrackId === targetSceneTrackId) return;
      const expectedVersion = latest.version ?? 1;
      try {
        const updated = await linkAnnotationTrack.mutateAsync({
          annotationId: latest.id,
          payload: {
            target_scene_track_id: targetSceneTrackId,
            expected_version: expectedVersion,
          },
        });
        camera2DHistory.push({
          kind: "link-track",
          annotationId: latest.id,
          beforeSceneTrackId,
          afterSceneTrackId: targetSceneTrackId,
          beforeClassName: latest.class_name,
          afterClassName: updated.class_name,
          currentVersion: updated.version ?? expectedVersion + 1,
        });
      } catch (err) {
        pushToast({
          msg: targetSceneTrackId ? "关联 3D 轨迹失败" : "解除 3D 关联失败",
          sub: String(err),
          kind: "error",
        });
      }
    },
    [
      camera2DHistory,
      linkAnnotationTrack,
      ownerSensorRoleByTrackId,
      primarySceneTrackIds,
      primaryTrackIds,
      pushToast,
      readOnly,
      taskId,
    ],
  );

  const handleAdoptProjection = useCallback(
    async (
      box3D: AnnotationResponse,
      cameraRole: string,
      projectedBbox: NormalizedBbox2D,
      existingMember: AnnotationResponse | null,
    ) => {
      if (readOnly || !taskId || !toolBindings?.bbox?.enabled || !box3D.scene_track_id) return;
      const projectedGeom: Geometry = {
        type: "bbox",
        x: projectedBbox.x,
        y: projectedBbox.y,
        w: projectedBbox.w,
        h: projectedBbox.h,
      };
      const latestExisting = existingMember
        ? (allCameraAnnotationsRef.current.find((ann) => ann.id === existingMember.id) ??
          existingMember)
        : null;
      if (latestExisting && latestExisting.geometry.type === "bbox") {
        if (latestExisting.is_locked) {
          pushToast({ msg: "当前 2D 成员已锁定，无法采用投影", kind: "warning" });
          return;
        }
        const after: AnnotationUpdatePayload = {
          geometry: projectedGeom,
          ...(latestExisting.calibration_stale ? { confirm_calibration: true } : {}),
        };
        try {
          await updateAnnotation.mutateAsync({
            annotationId: latestExisting.id,
            payload: after,
            etag: latestExisting.version != null ? String(latestExisting.version) : undefined,
          });
          camera2DHistory.push({
            kind: "update",
            annotationId: latestExisting.id,
            before: { geometry: latestExisting.geometry },
            after,
          });
          pushToast({ msg: "已采用当前 3D 投影更新 2D 成员", kind: "success" });
        } catch (err) {
          pushToast({ msg: "更新 2D 成员失败", sub: String(err), kind: "error" });
        }
        return;
      }

      const payload: AnnotationPayload = {
        client_request_id: randomId(),
        annotation_type: "bbox",
        tool_unit_id: "lidar_box_3d",
        class_name: box3D.class_name,
        geometry: projectedGeom,
        sensor_role: cameraRole,
        sensor_visibility: "visible",
        scene_track_id: box3D.scene_track_id,
        ...(box3D.track_id ? { track_id: box3D.track_id } : {}),
      };
      try {
        const created = await createAnnotation.mutateAsync(payload);
        camera2DHistory.push({
          kind: "create",
          annotationId: created.id,
          payload,
        });
        pushToast({ msg: "已采用当前 3D 投影固化为 2D 成员", kind: "success" });
      } catch (err) {
        pushToast({ msg: "固化 3D 投影失败", sub: String(err), kind: "error" });
      }
    },
    [
      camera2DHistory,
      createAnnotation,
      pushToast,
      readOnly,
      taskId,
      toolBindings,
      updateAnnotation,
    ],
  );

  const handleStartChangeCamera2DClass = useCallback(
    (annotationId: string) => {
      if (readOnly) return;
      const target = allCameraAnnotationsRef.current.find((ann) => ann.id === annotationId);
      if (!target || target.is_locked) return;
      const ownership = resolveCamera2DOwnershipKind(
        target,
        primarySceneTrackIds,
        primaryTrackIds,
        ownerSensorRoleByTrackId,
      );
      if (ownership === "linked-3d") {
        pushToast({ msg: "3D 联动标注的类别由 3D 轨迹统一管理", kind: "warning" });
        return;
      }
      const rect = viewportWrapRef.current?.getBoundingClientRect();
      const anchor = rect
        ? { left: Math.round(rect.left + rect.width / 2), top: Math.round(rect.top + 88) }
        : { left: 320, top: 160 };
      setCamera2DClassPickerTarget({ annotationId, anchor });
    },
    [ownerSensorRoleByTrackId, primarySceneTrackIds, primaryTrackIds, pushToast, readOnly],
  );

  const camera2DSelectionActionsRef = useRef({
    handleUpdateCameraVisibility,
    handleConfirmCameraCalibration,
    handleLinkCameraTrack,
    handleUpdateCameraAnnotationWithHistory,
    handleStartChangeCamera2DClass,
    handleDeleteCameraAnnotationWithHistory,
  });
  camera2DSelectionActionsRef.current = {
    handleUpdateCameraVisibility,
    handleConfirmCameraCalibration,
    handleLinkCameraTrack,
    handleUpdateCameraAnnotationWithHistory,
    handleStartChangeCamera2DClass,
    handleDeleteCameraAnnotationWithHistory,
  };

  const multimodalBridgeActionsRef = useRef({
    handleActivateThreeD,
    handleCycleCamera,
    handleToggleSplitView,
    handleCycleActiveGroup,
    handleOpenCamera2D,
    handleAdoptProjection,
    handleConfirmCameraCalibration,
    handleUpdateCameraVisibility,
    handleDeleteCameraAnnotationWithHistory,
    handleUpdateCameraAnnotationWithHistory,
    handleStartChangeCamera2DClass,
  });
  multimodalBridgeActionsRef.current = {
    handleActivateThreeD,
    handleCycleCamera,
    handleToggleSplitView,
    handleCycleActiveGroup,
    handleOpenCamera2D,
    handleAdoptProjection,
    handleConfirmCameraCalibration,
    handleUpdateCameraVisibility,
    handleDeleteCameraAnnotationWithHistory,
    handleUpdateCameraAnnotationWithHistory,
    handleStartChangeCamera2DClass,
  };

  const multimodalInspectorCameras = useMemo<readonly MultimodalInspectorCamera[]>(
    () =>
      orderedCameras.map((cam) => ({
        role: cam.role,
        name: cam.name,
        width: cam.width ?? null,
        height: cam.height ?? null,
        calibration: cam.calibration ?? null,
      })),
    [orderedCameras],
  );

  const multimodalBridge = useMemo<MultimodalWorkbenchBridge>(
    () => ({
      cameras: multimodalInspectorCameras,
      primarySceneTrackIds,
      primaryTrackIds,
      ownerSensorRoleByTrackId,
      liveDraftPsrStore,
      canSplitView: () => canSplitRef.current,
      activateThreeD: () => multimodalBridgeActionsRef.current.handleActivateThreeD(),
      cycleCamera: (dir) => multimodalBridgeActionsRef.current.handleCycleCamera(dir),
      toggleSplit: () => multimodalBridgeActionsRef.current.handleToggleSplitView(),
      cycleActiveGroup: () => multimodalBridgeActionsRef.current.handleCycleActiveGroup(),
      openCamera2D: (role, annotationId) =>
        multimodalBridgeActionsRef.current.handleOpenCamera2D(role, annotationId),
      adoptProjection: (box3D, cameraRole, projectedBbox, existingMember) =>
        multimodalBridgeActionsRef.current.handleAdoptProjection(
          box3D,
          cameraRole,
          projectedBbox,
          existingMember,
        ),
      confirmCalibration: (annotation) =>
        multimodalBridgeActionsRef.current.handleConfirmCameraCalibration(annotation),
      updateVisibility: (annotation, visibility) =>
        multimodalBridgeActionsRef.current.handleUpdateCameraVisibility(annotation, visibility),
      deleteCameraAnnotation: (annotationId) =>
        multimodalBridgeActionsRef.current.handleDeleteCameraAnnotationWithHistory(annotationId),
      updateCameraAnnotation: (annotationId, before, after) =>
        multimodalBridgeActionsRef.current.handleUpdateCameraAnnotationWithHistory(
          annotationId,
          before,
          after,
        ),
      startChangeCamera2DClass: (annotationId) =>
        multimodalBridgeActionsRef.current.handleStartChangeCamera2DClass(annotationId),
    }),
    [
      liveDraftPsrStore,
      multimodalInspectorCameras,
      ownerSensorRoleByTrackId,
      primarySceneTrackIds,
      primaryTrackIds,
    ],
  );

  useEffect(() => {
    if (!onMultimodalBridgeChange) return;
    onMultimodalBridgeChange(multimodalBridge);
    return () => onMultimodalBridgeChange(null);
  }, [multimodalBridge, onMultimodalBridgeChange]);

  useEffect(() => {
    if (!onSelectionCardChange || playbackActive) return;
    const rightOverlayInset = qualityPanelOpen ? QUALITY_PANEL_WIDTH : undefined;
    if (multiBoxSelected) {
      const selectedBoxIdSet = new Set(selectedBoxIds);
      const selectedBoxAnns = (annotations ?? []).filter((ann) => selectedBoxIdSet.has(ann.id));
      onSelectionCardChange({
        kind: "multi-box",
        rightOverlayInset,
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
        rightOverlayInset,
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
        rightOverlayInset,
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
    if (selectedCameraAnn && selectedCameraOwnership && selectedCameraAnn.sensor_role) {
      const role = selectedCameraAnn.sensor_role;
      const locked = Boolean(selectedCameraAnn.is_locked);
      const hidden = Boolean(selectedCameraAnn.is_hidden);
      const editable = !readOnly && !locked;
      const ann = selectedCameraAnn;
      onSelectionCardChange({
        kind: "camera_2d",
        rightOverlayInset,
        readOnly,
        annotation: ann,
        cameraRole: role,
        cameraName: cameraNameByRole.get(role) ?? role,
        ownership: selectedCameraOwnership,
        selectedEditable: editable,
        selectedLocked: locked,
        selectedHidden: hidden,
        attributeSchema: selectedCameraAttributeSchema,
        available3DTracks,
        onUpdateVisibility: (vis) =>
          void camera2DSelectionActionsRef.current.handleUpdateCameraVisibility(ann, vis),
        onConfirmCalibration: () =>
          void camera2DSelectionActionsRef.current.handleConfirmCameraCalibration(ann),
        onLinkTrack: (targetSceneTrackId) =>
          void camera2DSelectionActionsRef.current.handleLinkCameraTrack(ann, targetSceneTrackId),
        onChangeAttributes: (attributes) =>
          void camera2DSelectionActionsRef.current.handleUpdateCameraAnnotationWithHistory(
            ann.id,
            { attributes: ann.attributes ?? {} },
            { attributes },
          ),
        onStartChangeClass: () =>
          camera2DSelectionActionsRef.current.handleStartChangeCamera2DClass(ann.id),
        onToggleLock: () =>
          void camera2DSelectionActionsRef.current.handleUpdateCameraAnnotationWithHistory(
            ann.id,
            { is_locked: locked },
            { is_locked: !locked },
          ),
        onToggleHidden: () =>
          void camera2DSelectionActionsRef.current.handleUpdateCameraAnnotationWithHistory(
            ann.id,
            { is_hidden: hidden },
            { is_hidden: !hidden },
          ),
        onDelete: () =>
          void camera2DSelectionActionsRef.current.handleDeleteCameraAnnotationWithHistory(ann.id),
      });
      return;
    }
    onSelectionCardChange(null);
  }, [
    annotations,
    available3DTracks,
    boxAttributeSchema,
    cameraNameByRole,
    fittingSavePending,
    multiBoxSelected,
    onSelectionCardChange,
    playbackActive,
    qualityPanelOpen,
    readOnly,
    selectedAnn,
    selectedBox,
    selectedBoxForCard,
    selectedBoxForm,
    selectedBoxIds,
    selectedCameraAnn,
    selectedCameraAttributeSchema,
    selectedCameraOwnership,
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
            linkAnnotationTrack.isPending ||
            history.busy ||
            camera2DHistory.busy ||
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
                : calibrationSheetOpen ||
                    framePicker ||
                    classPickerAnchor ||
                    camera2DClassPickerTarget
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
    if (!inScene) {
      onTrackActionsBridgeChange(null);
      return;
    }
    onTrackActionsBridgeChange({
      openTrackOps: (targetTrackId: string) => {
        const match =
          (annotationsRef.current ?? []).find((a) => a.track_id === targetTrackId) ??
          allCameraAnnotationsRef.current.find((a) => a.track_id === targetTrackId);
        if (match) trackActionsStateRef.current.onSelectBox(match.id);
        onOpenTrackWorkbench?.({
          view: "track",
          trackOperation: "mark_absent",
        });
      },
      togglePlayObjectLoop,
      activeLoopTrackId,
    });
  }, [
    activeLoopTrackId,
    inScene,
    onOpenTrackWorkbench,
    onTrackActionsBridgeChange,
    togglePlayObjectLoop,
  ]);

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

  const selectedActiveCameraAnn = useMemo<AnnotationResponse | null>(() => {
    if (!activeCameraRole || !selectedCameraAnn) return null;
    return selectedCameraAnn.sensor_role === activeCameraRole ? selectedCameraAnn : null;
  }, [activeCameraRole, selectedCameraAnn]);
  const selectedActiveCameraTrackId = selectedActiveCameraAnn?.track_id ?? null;
  const selectedActiveCameraTimelineTrack = useMemo(
    () =>
      selectedActiveCameraTrackId && sceneTimelineSnapshot
        ? (sceneTimelineSnapshot.tracks.find(
            (item) => item.track_id === selectedActiveCameraTrackId,
          ) ?? null)
        : null,
    [sceneTimelineSnapshot, selectedActiveCameraTrackId],
  );
  const selectedActiveCameraTrackJumps = useMemo(
    () =>
      resolveSceneTrackJumpTargets(
        selectedActiveCameraTimelineTrack,
        sceneTimelineSnapshot?.currentFrame ?? null,
      ),
    [sceneTimelineSnapshot?.currentFrame, selectedActiveCameraTimelineTrack],
  );
  const activePrimaryStickyTrack =
    activeStickyTrack && !activeStickyTrack.ownerSensorRole ? activeStickyTrack : null;
  const activeCameraStickyTrack =
    activeStickyTrack && activeCameraRole && activeStickyTrack.ownerSensorRole === activeCameraRole
      ? activeStickyTrack
      : null;
  const activeCameraDisplayName = activeCameraRole
    ? (cameraNameByRole.get(activeCameraRole) ?? activeCameraRole)
    : null;
  const camera2DTrackContextActions = useMemo<TrackContextAction[]>(() => {
    if (!selectedActiveCameraAnn) return [];
    const actions: TrackContextAction[] = [];
    if (!readOnly && !selectedActiveCameraAnn.is_locked) {
      actions.push({
        id: "camera-2d-propagate-next",
        label: "延续到下帧",
        shortcut: "Shift+→",
        onClick: () => onCrossFramePropagate("next"),
      });
      if (selectedActiveCameraTrackId) {
        actions.push({
          id: "camera-2d-track-ops",
          label: "轨迹操作…",
          shortcut: "O",
          onClick: () =>
            onOpenTrackWorkbench?.({
              view: "track",
              trackOperation: "mark_absent",
            }),
        });
      }
    }
    return actions;
  }, [
    onCrossFramePropagate,
    onOpenTrackWorkbench,
    readOnly,
    selectedActiveCameraAnn,
    selectedActiveCameraTrackId,
  ]);
  const activeContextTrackId = isCamera2DSurfaceActive
    ? selectedActiveCameraTrackId
    : selectedTrackId;
  const activeContextTrackLabel = isCamera2DSurfaceActive
    ? (selectedActiveCameraAnn?.class_name ?? null)
    : selectedClass;

  const setPlainThreeDContainerRef = useCallback(
    (node: HTMLDivElement | null) => {
      setPlainThreeDSlot(node);
      setViewportWrapRef(node);
    },
    [setViewportWrapRef],
  );

  const renderCameraPanel = useCallback(
    ({
      camera,
      visible,
      focused,
    }: {
      camera: PointCloudCameraOut;
      visible: boolean;
      focused: boolean;
    }) => {
      if (!effectiveTaskId) return null;
      const calibrationSource =
        displayManifest?.cameras.find((entry) => entry.role === camera.role) ?? null;
      const canOpenCalibration = Boolean(
        calibrationSource?.calibration &&
        calibrationSource.calibration_revision &&
        calibrationSource.calibration_digest,
      );
      const cameraAnnotations = cameraAnnotationsByRole[camera.role] ?? EMPTY_CAMERA_2D_ANNOTATIONS;
      const cameraLabel = camera.name || camera.role;
      const isFocusedActiveCamera = focused && activeCameraRole === camera.role;
      const camera2DTrackContextSlot =
        sceneTimelineSnapshot && focused ? (
          <TrackContextBar
            inline
            testId="camera-2d-track-context-bar"
            ariaLabel="当前 2D 相机轨迹"
            frameLabel={`场景帧 F${sceneTimelineSnapshot.currentFrame}/${sceneTimelineSnapshot.frameCount}`}
            frameTestId="camera-2d-track-context-frame"
            frameBadge={playbackActive ? { label: "回放只读", tone: "amber" } : null}
            track={
              isFocusedActiveCamera && selectedActiveCameraAnn
                ? {
                    numberLabel:
                      selectedActiveCameraTrackId &&
                      trackRegistryRef.current.map.has(selectedActiveCameraTrackId)
                        ? `#${trackRegistryRef.current.map.get(selectedActiveCameraTrackId)}`
                        : null,
                    trackBadge: {
                      label:
                        selectedCameraOwnership?.kind === "linked-3d"
                          ? `${cameraLabel} · 3D 联动`
                          : selectedCameraOwnership?.kind === "standalone-track"
                            ? `${cameraLabel} 2D 轨迹`
                            : `${cameraLabel} 2D`,
                      tone: selectedCameraOwnership?.kind === "standalone-frame" ? "muted" : "info",
                      testId: "camera-2d-track-context-badge",
                    },
                    className: displayClassName(selectedActiveCameraAnn.class_name),
                    shortId: selectedActiveCameraTrackId
                      ? shortTrackId(selectedActiveCameraTrackId)
                      : null,
                    color: resolveObjectColorForCanvas(
                      selectedActiveCameraTrackId ?? selectedActiveCameraAnn.id,
                      selectedActiveCameraAnn.class_name,
                      objectColorState,
                    ),
                    stateLabel:
                      selectedActiveCameraAnn.temporal_role === "keyframe"
                        ? "关键帧"
                        : selectedActiveCameraAnn.temporal_role === "derived"
                          ? "派生"
                          : "单帧",
                    stateTone:
                      selectedActiveCameraAnn.temporal_role === "keyframe"
                        ? "emerald"
                        : selectedActiveCameraAnn.temporal_role === "derived"
                          ? "info"
                          : "muted",
                    locked: Boolean(selectedActiveCameraAnn.is_locked),
                    hidden: Boolean(selectedActiveCameraAnn.is_hidden),
                    readOnly,
                  }
                : isFocusedActiveCamera && activeCameraStickyTrack
                  ? {
                      numberLabel:
                        activeCameraStickyTrack.trackNumber != null
                          ? `#${activeCameraStickyTrack.trackNumber}`
                          : trackRegistryRef.current.map.has(activeCameraStickyTrack.trackId)
                            ? `#${trackRegistryRef.current.map.get(activeCameraStickyTrack.trackId)}`
                            : null,
                      trackBadge: {
                        label: `${cameraLabel} 2D 轨迹`,
                        tone: "info",
                        testId: "camera-2d-track-context-badge",
                      },
                      className: displayClassName(activeCameraStickyTrack.className),
                      shortId: shortTrackId(activeCameraStickyTrack.trackId),
                      color: resolveObjectColorForCanvas(
                        activeCameraStickyTrack.trackId,
                        activeCameraStickyTrack.className,
                        objectColorState,
                      ),
                      stateLabel: "粘轨迹",
                      stateTone: "info",
                      readOnly,
                    }
                  : null
            }
            emptySummary={
              camera2DTemporalScope === "track"
                ? `选择 ${cameraLabel} 2D 轨迹查看跨帧状态`
                : `当前 ${cameraLabel} 为单帧模式`
            }
            previousTarget={
              isFocusedActiveCamera && selectedActiveCameraAnn && selectedActiveCameraTrackId
                ? {
                    label: selectedActiveCameraTrackJumps.usesKeyframes
                      ? "上一关键帧"
                      : "上一轨迹帧",
                    frame: selectedActiveCameraTrackJumps.previousFrame,
                    onJump: (frame) =>
                      sceneTimelineSnapshot.seekToFrame(frame, selectedActiveCameraTrackId),
                  }
                : null
            }
            nextTarget={
              isFocusedActiveCamera && selectedActiveCameraAnn && selectedActiveCameraTrackId
                ? {
                    label: selectedActiveCameraTrackJumps.usesKeyframes
                      ? "下一关键帧"
                      : "下一轨迹帧",
                    frame: selectedActiveCameraTrackJumps.nextFrame,
                    onJump: (frame) =>
                      sceneTimelineSnapshot.seekToFrame(frame, selectedActiveCameraTrackId),
                  }
                : null
            }
            actions={
              isFocusedActiveCamera &&
              !selectedActiveCameraAnn &&
              activeCameraStickyTrack &&
              onDetachStickyTrack
                ? [
                    {
                      id: "detach-sticky",
                      label: "脱离轨迹",
                      shortcut: "Esc",
                      onClick: onDetachStickyTrack,
                    },
                  ]
                : isFocusedActiveCamera
                  ? camera2DTrackContextActions
                  : []
            }
          />
        ) : undefined;
      return (
        <div
          data-testid="camera-2d-stage-host"
          data-active={visible ? "true" : "false"}
          aria-hidden={!visible || undefined}
          className="flex min-h-0 flex-1 flex-col bg-background"
        >
          <Camera2DStage
            active={visible}
            keyboardEnabled={focused}
            taskId={effectiveTaskId}
            projectId={resolvedProjectId || undefined}
            camera={camera}
            calibrationRevision={calibrationSource?.calibration_revision}
            tool={tool}
            activeClass={activeClass}
            onSetActiveClass={onSetActiveClass ?? NOOP_SET_ACTIVE_CLASS}
            toolBindings={project?.tool_bindings ?? undefined}
            projectRenderingConfig={project?.rendering_config ?? null}
            cameraAnnotations={cameraAnnotations}
            sceneBoxes={committedBoxes}
            liveDraftPsrStore={liveDraftPsrStore}
            highlighted3DBoxIds={highlightedIds}
            getPointPositions={getCamera2DPointPositions}
            pointCloudRevision={pointCloudReadyForDisplay ? pointCloudRevision : -1}
            sharedPointSnapshot={pointCloudReadyForDisplay ? sharedPointSnapshot : null}
            camera2DTemporalScope={camera2DTemporalScope}
            inScene={inScene}
            playbackActive={playbackActive}
            activeStickyTrack={
              activeStickyTrack?.ownerSensorRole === camera.role ? activeStickyTrack : null
            }
            onDetachStickyTrack={onDetachStickyTrack}
            readOnly={readOnly}
            spacePan={spacePan}
            fitTick={fitTick}
            recentClasses={recentClasses}
            onRecordRecentClass={onRecordRecentClass ?? NOOP_RECORD_RECENT_CLASS}
            boxPlaceClass={boxPlaceClass}
            onAlign3DView={
              camera.calibration
                ? () => {
                    handleMoveToCameraPose(camera.calibration!);
                    handleActivateThreeD();
                  }
                : undefined
            }
            onOpenCalibration={
              canOpenCalibration
                ? () => {
                    setCalibrationCameraRole(camera.role);
                    setCalibrationSheetOpen(true);
                  }
                : undefined
            }
            onSeedBox={handleSeedBox}
            seedBoxSaving={boxCreationSaving}
            onOpenProjectToolSettings={onOpenProjectToolSettings}
            selected2DIds={selectedIds}
            onSelect2DIds={handleCamera2DSelectIds}
            onSelect3DBox={handleSelectProjectedBox}
            onCursorMove={onCursorMove}
            primarySceneTrackIds={primarySceneTrackIds}
            primaryTrackIds={primaryTrackIds}
            ownerSensorRoleByTrackId={ownerSensorRoleByTrackId}
            onRecordHistory={camera2DHistory.push}
            trackContextSlot={camera2DTrackContextSlot}
          />
        </div>
      );
    },
    [
      activeCameraRole,
      activeCameraStickyTrack,
      activeClass,
      activeStickyTrack,
      boxCreationSaving,
      boxPlaceClass,
      camera2DHistory.push,
      getCamera2DPointPositions,
      pointCloudReadyForDisplay,
      pointCloudRevision,
      sharedPointSnapshot,
      camera2DTemporalScope,
      camera2DTrackContextActions,
      cameraAnnotationsByRole,
      committedBoxes,
      displayManifest?.cameras,
      effectiveTaskId,
      inScene,
      fitTick,
      handleActivateThreeD,
      handleCamera2DSelectIds,
      handleSelectProjectedBox,
      handleMoveToCameraPose,
      handleSeedBox,
      highlightedIds,
      liveDraftPsrStore,
      objectColorState,
      onCursorMove,
      onDetachStickyTrack,
      onOpenProjectToolSettings,
      onRecordRecentClass,
      onSetActiveClass,
      ownerSensorRoleByTrackId,
      playbackActive,
      primarySceneTrackIds,
      primaryTrackIds,
      project?.rendering_config,
      project?.tool_bindings,
      readOnly,
      recentClasses,
      resolvedProjectId,
      sceneTimelineSnapshot,
      selectedActiveCameraAnn,
      selectedActiveCameraTrackId,
      selectedActiveCameraTrackJumps.nextFrame,
      selectedActiveCameraTrackJumps.previousFrame,
      selectedActiveCameraTrackJumps.usesKeyframes,
      selectedCameraOwnership?.kind,
      selectedIds,
      spacePan,
      tool,
    ],
  );

  const threeDPaneContent = (
    <>
      <ViewportDisplayHeader
        surface="3d"
        userId={userId}
        renderControl={renderDisplayControl}
        leadingSlot={
          reviewDiffMode !== undefined && onSetReviewDiffMode ? (
            <ReviewDiffModeControl diffMode={reviewDiffMode} onSetDiffMode={onSetReviewDiffMode} />
          ) : undefined
        }
        contextSlot={
          sceneTimelineSnapshot ? (
            <TrackContextBar
              inline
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
                  : activePrimaryStickyTrack
                    ? {
                        numberLabel:
                          activePrimaryStickyTrack.trackNumber != null
                            ? `#${activePrimaryStickyTrack.trackNumber}`
                            : trackRegistryRef.current.map.has(activePrimaryStickyTrack.trackId)
                              ? `#${trackRegistryRef.current.map.get(activePrimaryStickyTrack.trackId)}`
                              : null,
                        className: activePrimaryStickyTrack.className,
                        shortId: shortTrackId(activePrimaryStickyTrack.trackId),
                        color: resolveObjectColorForCanvas(
                          activePrimaryStickyTrack.trackId,
                          activePrimaryStickyTrack.className,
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
                !selectedBox && activePrimaryStickyTrack && onDetachStickyTrack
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
      <div className="relative min-h-0 flex-1 [--top-toolbar-height:48px]">
        <div
          ref={viewportRef}
          className={[
            drawingSelection || measuring
              ? `${VIEWPORT} ${boxCreationSaving && placing ? CREATION_BLOCKED : PLACING}`
              : VIEWPORT,
            !isThreeDVisible ? "pointer-events-none" : "",
          ]
            .filter(Boolean)
            .join(" ")}
          data-testid="pc-viewport"
          aria-hidden={!isThreeDVisible || undefined}
          tabIndex={!isThreeDVisible ? -1 : 0}
          role="region"
          aria-label="点云标注画布"
          aria-haspopup={keyboardMenuAvailable ? "menu" : undefined}
          onKeyDown={(event) => {
            if (!keyboardMenuAvailable || !isThreeDSurfaceActive) return;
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

        {isThreeDVisible && previewRect && (
          <div ref={boxSelectRectRef} className={BOX_SELECT_RECT} />
        )}
        {isThreeDVisible &&
          (previewPath.length > 0 || pointMaskPolygonPoints.length > 0) &&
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

        {isThreeDVisible && pointMasking && pointMaskSelectMode === "brush" && pointMaskCursor && (
          <svg className={POINT_MASK_PATH_PREVIEW} aria-hidden="true">
            <circle
              className="[fill:none] [stroke:var(--sc-canvas-selection)] [stroke-width:1.5] [stroke-dasharray:4_3]"
              cx={pointMaskCursor.x}
              cy={pointMaskCursor.y}
              r={pointMaskBrushRadiusPx}
            />
          </svg>
        )}

        {isThreeDVisible && (
          <ThreeDToolBar
            tool={threeDTool}
            boxScope={boxScope}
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
        )}

        {isThreeDVisible && conventionMismatches.length > 0 && (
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

        {isThreeDVisible && (
          <ThreeDViewportNotice
            manifestError={Boolean(error)}
            originalError={originalError}
            loadError={loadError}
            rendererError={rendererError}
            pointMaskUnsupported={threeDTool === "point-mask" && !canPlacePointMask}
          />
        )}

        <CameraProjectionGpuProvider value={cameraProjectionGpuContext}>
          <ThreeDCameraOverlayLayer
            showFloatingPanels={
              isThreeDVisible &&
              cameraPresentation === "floating" &&
              (dockLayout?.cameraVisible ?? true)
            }
            excludedRoles={dockState.visibleCameraRoles}
            frameIndex={displayManifest?.frame_index ?? null}
            playbackActive={playbackActive}
            onDisplayedImageChange={handleCameraImageDisplayed}
            cameraGroups={cameraGroups}
            boxes={boxes}
            highlightedIds={highlightedIds}
            onSelectBox={onSelectBox}
            cameraAnnotationsByRole={cameraAnnotationsByRole}
            selectedCameraAnnotationId={selectedCameraAnn?.id ?? null}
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
            onOpenCamera2D={handleOpenCamera2D}
          />
        </CameraProjectionGpuProvider>
      </div>
    </>
  );

  const canvasOverlays = (
    <>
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
      {camera2DClassPickerTarget &&
        (() => {
          const target = allCameraAnnotations.find(
            (ann) => ann.id === camera2DClassPickerTarget.annotationId,
          );
          if (!target) return null;
          const unitId = (target.tool_unit_id ??
            toolUnitForGeometryType(target.geometry.type)) as ToolUnitId;
          const unitClasses = classesForUnit(toolBindings, unitId);
          const pickerClasses =
            unitClasses.length > 0 ? unitClasses : Object.keys(project?.classes_config ?? {});
          return (
            <ClassPickerPopover
              position="fixed"
              anchor={camera2DClassPickerTarget.anchor}
              classes={pickerClasses}
              recent={recentClasses}
              defaultClass={target.class_name}
              title="改类别"
              onPick={(cls) => {
                if (cls !== target.class_name) {
                  void handleUpdateCameraAnnotationWithHistory(
                    target.id,
                    { class_name: target.class_name },
                    { class_name: cls },
                  );
                  onRecordRecentClass?.(cls);
                }
                setCamera2DClassPickerTarget(null);
              }}
              onCancel={() => setCamera2DClassPickerTarget(null)}
            />
          );
        })()}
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
          <CameraProjectionGpuProvider value={cameraProjectionGpuContext}>
            <CameraDockPanel
              cameras={cameras}
              frameIndex={displayManifest?.frame_index ?? null}
              playbackActive={playbackActive}
              onDisplayedImageChange={handleCameraImageDisplayed}
              boxes={boxes}
              highlightedIds={highlightedIds}
              onSelectBox={onSelectBox}
              cameraAnnotationsByRole={cameraAnnotationsByRole}
              selectedCameraAnnotationId={selectedCameraAnn?.id ?? null}
              onOpenCamera2D={handleOpenCamera2D}
              bestRole={bestCameraRole}
              getPointPositions={getPointPositions}
              showDepth={depthOn}
              pointDensity={cameraPointDensity}
              onCyclePointDensity={handleCycleCameraPointDensity}
              enhanceContrast={cameraEnhanceContrast}
              onToggleEnhanceContrast={handleToggleCameraEnhanceContrast}
              onMoveToCameraPose={handleMoveToCameraPose}
              onSplitCamera={handleEnterSplitCamera}
              canSplit={canSplit}
              splitDisabledReason={splitDisabledReason}
              onEnlarge={(role) => handleOpenCamera2D(role)}
              visible={cameraPresentation === "docked" && dockLayout.panelVisible["camera-view"]}
              loading={isLoading && cameras.length === 0}
              error={error && cameras.length === 0 ? "相机数据加载失败" : null}
              resetKey={cameraResetKey}
            />
          </CameraProjectionGpuProvider>,
          dockLayout.targets["camera-view"],
        )}

      {qualityPanelOpen && project && manifest?.scene_id && (
        <PointCloudQualityPanel
          projectId={project.id}
          sceneId={manifest.scene_id}
          taskId={taskId ?? ""}
          canScanScene={qualityCanScanScene}
          canGovern={qualityCanScanScene}
          qualityConfig={project.point_cloud_quality_config as PointCloudQualityConfig | undefined}
          classes={boxClasses}
          onClose={() => setQualityPanelOpen(false)}
          onLocate={handleLocateQualityIssue}
        />
      )}
      {calibrationSheetOpen &&
        activeCameraCalibrationSource?.calibration &&
        activeCameraCalibrationSource.calibration_revision &&
        activeCameraCalibrationSource.calibration_digest && (
          <Suspense fallback={null}>
            <SensorCalibrationSheet
              open
              onOpenChange={(nextOpen) => {
                setCalibrationSheetOpen(nextOpen);
                if (!nextOpen) setCalibrationCameraRole(null);
              }}
              taskId={taskId}
              projectId={resolvedProjectId || null}
              cameraName={activeCameraCalibrationSource.name}
              cameraRole={activeCameraCalibrationSource.role}
              calibration={activeCameraCalibrationSource.calibration}
              revision={activeCameraCalibrationSource.calibration_revision}
              digest={activeCameraCalibrationSource.calibration_digest}
              canManage={!readOnly && canManageCalibration}
            />
          </Suspense>
        )}
    </>
  );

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
      {createPortal(threeDPaneContent, threeDPortalHost)}
      {hasCameras ? (
        <MultimodalCanvasDockview
          dockRef={canvasDockRef}
          containerRef={setViewportWrapRef}
          cameras={orderedCameras}
          countsByRole={cameraAnnotationCountsByRole}
          canSplit={canSplit}
          splitDisabledReason={splitDisabledReason}
          contextKey={canvasDockContextKey}
          taskId={effectiveTaskId}
          sceneId={displayManifest?.scene_id ?? null}
          isFrameLoaded={isFrameLoaded}
          onDockStateChange={handleDockStateChange}
          onMissingCameraFallback={handleMissingCameraFallback}
          onThreeDViewportResize={handleThreeDViewportResize}
          onThreeDSlotMount={setDockThreeDSlot}
          renderCameraPanel={renderCameraPanel}
          overlays={canvasOverlays}
        />
      ) : (
        <div
          ref={setPlainThreeDContainerRef}
          data-testid="multimodal-canvas-split-container"
          data-canvas-mode="3d"
          className="relative flex min-h-0 flex-1 flex-col"
        >
          {canvasOverlays}
        </div>
      )}
      {project?.scene_mode && (
        <ThreeDPlaybackDock
          stageRootRef={stageRootRef}
          taskId={effectiveTaskId}
          trackId={
            playbackActive ? (playbackTrackId ?? activeContextTrackId) : activeContextTrackId
          }
          selectedTrackLabel={activeContextTrackLabel}
          activeCameraRole={activeCameraRole}
          activeCameraName={activeCameraDisplayName}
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
          enlargedCameraOverlay={!isThreeDSurfaceActive}
          dockPreference={playbackDock}
          onDockPreferenceChange={(next) =>
            onWorkbenchLayoutChange({ playbackDock: { "3d": next } })
          }
          onSceneTracksChange={setSceneTracks}
          onSceneContextChange={onSceneContextChange}
          onSceneTimelineSnapshotChange={handleSceneTimelineSnapshotChange}
          playObjectLoop={playObjectLoop}
          onPlayObjectLoopChange={setPlayObjectLoop}
          onOpenTrackWorkbench={onOpenTrackWorkbench}
        />
      )}
    </div>
  );
}

export default ThreeDWorkbench;
