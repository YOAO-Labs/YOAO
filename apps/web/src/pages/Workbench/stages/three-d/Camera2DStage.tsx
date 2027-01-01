import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Aperture, Compass, Cuboid, PackagePlus, Sparkles } from "lucide-react";
import { useStore } from "zustand";
import { Layer, Rect } from "react-konva";
import type { ProjectRenderingConfig, ToolBindings } from "@/api/projects";
import type { AnnotationPayload, AnnotationUpdatePayload } from "@/api/tasks";
import { Switch } from "@/components/shadcn/ui/switch";
import { Icon } from "@/components/ui/Icon";
import { useToastStore } from "@/components/ui/Toast";
import { useCreateAnnotation, useDeleteAnnotation, useUpdateAnnotation } from "@/hooks/useTasks";
import { useAuthStore } from "@/stores/authStore";
import type {
  Annotation,
  AnnotationResponse,
  Geometry,
  Keypoint,
  PointCloudCameraOut,
  RotatedBboxGeometry,
  SensorCalibration,
} from "@/types";
import { randomId } from "@/utils/id";
import { ImageStage } from "../../stage/ImageStage";
import { Minimap } from "../../stage/Minimap";
import { isSelfIntersecting, type Pt } from "../../stage/polygonGeom";
import { clampScale, fitAwareScaleRange } from "../../stage/shared/viewport/zoom";
import type { KeypointDraftHandle, PolygonDraftHandle } from "../../stage/tools";
import { lidarUnitMode } from "../../stage/lidarToolUnits";
import { toolUnitForGeometryType, toolUnitForTool } from "../../stage/tools/toolUnits";
import { getMissingRequired } from "../../shell/AttributeForm";
import { ClassPickerPopover } from "../../shell/ClassPickerPopover";
import { ManualCreationPopover } from "../../shell/ManualCreationPopover";
import {
  DisplaySegmentedChoice,
  ViewportDisplayHeader,
  ViewportHeaderToggle,
  ViewportZoomControl,
} from "../../shell/ViewportDisplayHeader";
import type { ViewportDisplayControlId } from "../../shell/viewportDisplayRegistry";
import {
  FillOpacityDisplayControl,
  FocusSelectionDisplayControl,
  LabelOverlayDisplayControl,
  MediaEnhanceDisplayControl,
  MinimapDisplayControl,
  ObjectColorModeDisplayControl,
  POPOVER_ACTION_BTN,
  PixelSamplingDisplayControl,
  SnapGridDisplayControl,
  StrokeWidthDisplayControl,
} from "../../shell/workbenchDisplayControls";
import {
  fitZoomPresetViewport,
  zoomViewportAroundCenter,
} from "../../shell/workbenchDisplayControls.helpers";
import { useFocusSelectionBehavior } from "../../state/objectColorModeStore";
import { useWorkbenchConfig } from "../../state/useWorkbenchConfig";
import { useMediaEnhanceParams } from "../../stage/shared/mediaImageEnhancer";
import {
  creationAttributeDefaults,
  manualDrawingPayload,
  type ManualCreationDraft,
} from "../../state/manualImageCreation";
import {
  annotationToBox,
  bboxGeom,
  keypointGeom,
  polygonBounds,
  polygonGeom,
} from "../../state/transforms";
import { attributeSchemaForUnit, classesForUnit } from "../../state/useToolBindings";
import { usePolygonDraftPoints } from "../../state/usePolygonDraftPoints";
import { createImageViewportStore, type Viewport } from "../../state/useViewportTransform";
import {
  type EditingClass,
  type Geom,
  type PendingDrawing,
  type SceneTemporalScope,
  type StickySceneTrack,
  type Tool,
} from "../../state/useWorkbenchState";
import { isWorkbenchInteractionBlocked } from "../../state/workbenchInteractionGuards";
import {
  pickNearClippedProjectedBox,
  projectSingleBoxToCameraPixelsNearClipped,
} from "../../engine-gpu/Camera3DProjectionGpuPass";
import type { MediaGpuCamera3DProjectionInput } from "../../engine-gpu/MediaGpuUnderlay";
import type { SharedPointPositionSnapshot } from "../../engine-gpu/sharedPointPositionBuffer";
import { Camera3DProjectionKonvaLayer } from "./Camera3DProjectionKonvaLayer";
import { normalizeRect, type SeedRect } from "./geometry/frustum";
import type { LiveDraftPsrStore } from "./liveDraftPsrStore";
import { hasEnabledCamera2DToolUnits, resolveCamera2DOwnershipKind } from "./multimodalAnnotations";
import type { Camera2DHistoryCommand } from "./useCamera2DHistory";
import type { SceneBox } from "./PointCloudScene";
import { useCameraOriginalImage } from "./useCameraOriginalImage";

const POINT_DENSITY_STEPS = [0, 25, 50, 100] as const;
const MIN_SEED_DRAG_PX = 6;
const EMPTY_AI_BOXES: never[] = [];
const NOOP_CURSOR = () => {};

export interface Camera2DStageProps {
  active?: boolean;
  keyboardEnabled?: boolean;
  taskId: string;
  projectId: string | undefined;
  camera: PointCloudCameraOut;
  calibrationRevision?: number | null;
  tool: Tool;
  activeClass: string;
  onSetActiveClass: (cls: string) => void;
  toolBindings?: ToolBindings;
  projectRenderingConfig?: ProjectRenderingConfig | null;
  cameraAnnotations: readonly AnnotationResponse[];
  sceneBoxes: readonly SceneBox[];
  liveDraftPsrStore?: LiveDraftPsrStore | null;
  highlighted3DBoxIds: ReadonlySet<string>;
  pointPositions?: Float32Array | null;
  getPointPositions?: () => Float32Array | null;
  pointCloudRevision?: number;
  sharedPointSnapshot?: SharedPointPositionSnapshot | null;
  camera2DTemporalScope: SceneTemporalScope;
  inScene: boolean;
  playbackActive?: boolean;
  activeStickyTrack?: StickySceneTrack | null;
  onDetachStickyTrack?: () => void;
  readOnly: boolean;
  spacePan: boolean;
  fitTick: number;
  recentClasses: string[];
  onRecordRecentClass: (cls: string) => void;
  boxPlaceClass?: string | null;
  onAlign3DView?: () => void;
  onOpenCalibration?: () => void;
  onSeedBox?: (rect: SeedRect, calibration: SensorCalibration) => void;
  seedBoxSaving?: boolean;
  onOpenProjectToolSettings?: () => void;
  selected2DIds: string[];
  onSelect2DIds: (ids: string[]) => void;
  onSelect3DBox?: (id: string) => void;
  onCursorMove?: (pt: { x: number; y: number } | null) => void;
  primarySceneTrackIds?: ReadonlySet<string>;
  primaryTrackIds?: ReadonlySet<string>;
  ownerSensorRoleByTrackId?: ReadonlyMap<string, string | null>;
  onRecordHistory?: (command: Camera2DHistoryCommand) => void;
  trackContextSlot?: ReactNode;
}

const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

function buildBeforeUpdatePayload(
  target: AnnotationResponse,
  patch: AnnotationUpdatePayload,
): AnnotationUpdatePayload {
  const before: AnnotationUpdatePayload = {};
  if (patch.geometry !== undefined) before.geometry = target.geometry;
  if (patch.class_name !== undefined) before.class_name = target.class_name;
  if (patch.attributes !== undefined) before.attributes = target.attributes ?? {};
  if (patch.is_locked !== undefined) before.is_locked = Boolean(target.is_locked);
  if (patch.is_hidden !== undefined) before.is_hidden = Boolean(target.is_hidden);
  if (patch.z_order !== undefined) before.z_order = target.z_order ?? 0;
  if (patch.sensor_visibility !== undefined) {
    before.sensor_visibility = target.sensor_visibility ?? "visible";
  }
  return before;
}

interface SeedDragState {
  pointerId: number;
  sx: number;
  sy: number;
  cx: number;
  cy: number;
}

function isEditableTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el) return false;
  return (
    el.tagName === "INPUT" ||
    el.tagName === "TEXTAREA" ||
    el.tagName === "SELECT" ||
    el.isContentEditable
  );
}

function clampUnit(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function Camera3DProjectionLabelsOverlay({
  calibration,
  boxes,
  highlightedIds,
  liveDraftPsrStore,
  canvasWidth,
  canvasHeight,
  panX,
  panY,
  scale,
}: {
  calibration: SensorCalibration;
  boxes: readonly SceneBox[];
  highlightedIds: ReadonlySet<string>;
  liveDraftPsrStore: LiveDraftPsrStore | null;
  canvasWidth: number;
  canvasHeight: number;
  panX: number;
  panY: number;
  scale: number;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const drawArgsRef = useRef({
    calibration,
    boxes,
    highlightedIds,
    liveDraftPsrStore,
    canvasWidth,
    canvasHeight,
    panX,
    panY,
    scale,
  });
  drawArgsRef.current = {
    calibration,
    boxes,
    highlightedIds,
    liveDraftPsrStore,
    canvasWidth,
    canvasHeight,
    panX,
    panY,
    scale,
  };

  const paintLabels = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const args = drawArgsRef.current;
    const width = Math.max(0, Math.round(args.canvasWidth));
    const height = Math.max(0, Math.round(args.canvasHeight));
    if (width <= 0 || height <= 0) return;
    const dpr = typeof window !== "undefined" ? Math.max(1, window.devicePixelRatio || 1) : 1;
    const backingW = Math.round(width * dpr);
    const backingH = Math.round(height * dpr);
    if (canvas.width !== backingW || canvas.height !== backingH) {
      canvas.width = backingW;
      canvas.height = backingH;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    if (args.boxes.length === 0) return;

    const liveDraft = args.liveDraftPsrStore?.get() ?? null;
    const fontSize = 11;
    ctx.font = `500 ${fontSize}px sans-serif`;
    const padX = 4;
    const padY = 2;

    for (const baseBox of args.boxes) {
      const effectiveBox: SceneBox =
        liveDraft && liveDraft.id === baseBox.id
          ? {
              ...baseBox,
              center: [liveDraft.psr.center[0], liveDraft.psr.center[1], liveDraft.psr.center[2]],
              size: [
                Math.abs(liveDraft.psr.size[0]),
                Math.abs(liveDraft.psr.size[1]),
                Math.abs(liveDraft.psr.size[2]),
              ],
              rotation: [
                liveDraft.psr.rotation[0],
                liveDraft.psr.rotation[1],
                liveDraft.psr.rotation[2],
              ],
            }
          : baseBox;
      const projected = projectSingleBoxToCameraPixelsNearClipped(
        effectiveBox,
        args.calibration,
        args.highlightedIds.has(baseBox.id),
      );
      if (!projected?.labelAnchor) continue;
      const sx = projected.labelAnchor.x * args.scale + args.panX;
      const sy = projected.labelAnchor.y * args.scale + args.panY;
      if (sx < -240 || sx > width + 40 || sy < -40 || sy > height + 40) continue;
      const text = projected.labelAnchor.text;
      const metrics = ctx.measureText(text);
      const boxW = metrics.width + padX * 2;
      const boxH = fontSize + padY * 2;
      const bx = sx;
      const by = Math.max(0, sy - boxH - 2);
      ctx.globalAlpha = 0.92;
      ctx.fillStyle = "rgba(15, 23, 42, 0.72)";
      ctx.fillRect(bx, by, boxW, boxH);
      ctx.fillStyle = projected.color;
      ctx.fillText(text, bx + padX, by + padY + fontSize * 0.82);
    }
  }, []);

  useEffect(() => {
    paintLabels();
  }, [
    calibration,
    boxes,
    highlightedIds,
    canvasWidth,
    canvasHeight,
    panX,
    panY,
    scale,
    paintLabels,
  ]);

  useEffect(() => {
    if (!liveDraftPsrStore) return;
    return liveDraftPsrStore.subscribe(() => {
      paintLabels();
    });
  }, [liveDraftPsrStore, paintLabels]);

  if (canvasWidth <= 0 || canvasHeight <= 0 || boxes.length === 0) return null;

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      data-testid="camera-2d-3d-labels-overlay"
      className="pointer-events-none absolute inset-0 size-full"
    />
  );
}

function Camera2DStageImpl({
  active = true,
  keyboardEnabled,
  taskId,
  projectId,
  camera,
  calibrationRevision,
  tool,
  activeClass,
  onSetActiveClass,
  toolBindings,
  projectRenderingConfig,
  cameraAnnotations,
  sceneBoxes,
  liveDraftPsrStore = null,
  highlighted3DBoxIds,
  pointPositions = null,
  getPointPositions,
  pointCloudRevision,
  sharedPointSnapshot = null,
  camera2DTemporalScope,
  inScene,
  playbackActive = false,
  activeStickyTrack = null,
  onDetachStickyTrack,
  readOnly,
  spacePan,
  fitTick,
  recentClasses,
  onRecordRecentClass,
  boxPlaceClass,
  onAlign3DView,
  onOpenCalibration,
  onSeedBox,
  seedBoxSaving = false,
  onOpenProjectToolSettings,
  selected2DIds,
  onSelect2DIds,
  onSelect3DBox,
  onCursorMove,
  primarySceneTrackIds = EMPTY_STRING_SET,
  primaryTrackIds,
  ownerSensorRoleByTrackId,
  onRecordHistory,
  trackContextSlot,
}: Camera2DStageProps) {
  const pushToast = useToastStore((state) => state.push);
  const userId = useAuthStore((state) => state.user?.id ?? null);
  const {
    config: workbenchConfig,
    lockedFields,
    setFields: onWorkbenchConfigChange,
  } = useWorkbenchConfig(projectRenderingConfig);
  const mediaEnhance = useMediaEnhanceParams(workbenchConfig.image.cssImageFilter);
  const focusSelectionEnabled = workbenchConfig.common.focusSelectionEnabled;
  const focusSelectionBehavior = useFocusSelectionBehavior();
  const calibrated = Boolean(camera.calibration);
  const hasEnabled2DUnits = useMemo(
    () => hasEnabledCamera2DToolUnits(toolBindings),
    [toolBindings],
  );

  const [show3DProjection, setShow3DProjection] = useState(true);
  const [pointDensity, setPointDensity] = useState<(typeof POINT_DENSITY_STEPS)[number]>(0);
  const [camera3dGpuBackend, setCamera3dGpuBackend] = useState<
    "initializing" | "active" | "fallback"
  >("fallback");
  const [showMinimap, setShowMinimap] = useState(false);
  const [seedMode, setSeedMode] = useState(false);
  const [seedDrag, setSeedDrag] = useState<SeedDragState | null>(null);
  const [localFitTick, setLocalFitTick] = useState(0);
  const [stageGeom, setStageGeom] = useState<{
    imgW: number;
    imgH: number;
    vpSize: { w: number; h: number };
  }>({ imgW: 0, imgH: 0, vpSize: { w: 0, h: 0 } });
  const [pendingDrawing, setPendingDrawing] = useState<PendingDrawing>(null);
  const [editingClass, setEditingClass] = useState<EditingClass>(null);

  const stageHostRef = useRef<HTMLDivElement>(null);
  const [viewportStore] = useState(createImageViewportStore);
  const vp = useStore(viewportStore);
  const setVp: React.Dispatch<React.SetStateAction<Viewport>> = useCallback(
    (updater) => {
      viewportStore.setState((prev) => (typeof updater === "function" ? updater(prev) : updater));
    },
    [viewportStore],
  );

  const prevCameraRoleRef = useRef<string>(camera.role);
  const sameCameraRole = prevCameraRoleRef.current === camera.role;
  const cameraImage = useCameraOriginalImage(camera.image_url, {
    lane: "active",
    retainPrevious: playbackActive && sameCameraRole,
  });
  const [loadedImageUrl, setLoadedImageUrl] = useState<string | null>(null);
  const currentImageReady = !cameraImage.retained && loadedImageUrl === cameraImage.url;
  useEffect(() => {
    prevCameraRoleRef.current = camera.role;
  }, [camera.role]);

  const createAnnotation = useCreateAnnotation(taskId, null, { includeCameraMembers: true });
  const updateAnnotation = useUpdateAnnotation(taskId, undefined, undefined, null, {
    includeCameraMembers: true,
  });
  const deleteAnnotation = useDeleteAnnotation(taskId, null, { includeCameraMembers: true });

  const {
    points: polygonDraftPoints,
    setPoints: setPolygonDraftPoints,
    getPoints: getPolygonDraftPoints,
  } = usePolygonDraftPoints();
  const [keypointDraftPoints, setKeypointDraftPoints] = useState<Keypoint[]>([]);
  const keypointSchema = useMemo(
    () => toolBindings?.keypoint?.keypoint_schema ?? null,
    [toolBindings],
  );

  const userBoxes = useMemo<Annotation[]>(
    () => cameraAnnotations.map((item) => annotationToBox(item)),
    [cameraAnnotations],
  );
  const annotationById = useMemo(() => {
    const map = new Map<string, AnnotationResponse>();
    for (const item of cameraAnnotations) map.set(item.id, item);
    return map;
  }, [cameraAnnotations]);
  const userBoxById = useMemo(() => {
    const map = new Map<string, Annotation>();
    for (const box of userBoxes) map.set(box.id, box);
    return map;
  }, [userBoxes]);

  const selectedId = selected2DIds[selected2DIds.length - 1] ?? null;

  useEffect(() => {
    setSeedMode(false);
    setSeedDrag(null);
    setPendingDrawing(null);
    setEditingClass(null);
    setPolygonDraftPoints([]);
    setKeypointDraftPoints([]);
  }, [camera.role, taskId, setPolygonDraftPoints]);

  useEffect(() => {
    setLocalFitTick((value) => value + 1);
  }, [camera.role]);

  useEffect(() => {
    if (!calibrated && seedMode) {
      setSeedMode(false);
      setSeedDrag(null);
    }
  }, [calibrated, seedMode]);

  useEffect(() => {
    if (!active) {
      setSeedMode(false);
      setSeedDrag(null);
      setPendingDrawing(null);
      setEditingClass(null);
    }
  }, [active]);

  useEffect(() => {
    setPolygonDraftPoints([]);
    setKeypointDraftPoints([]);
  }, [tool, setPolygonDraftPoints]);

  const canSeed3D = Boolean(calibrated && !readOnly && boxPlaceClass && onSeedBox);
  const effectiveShow3D = calibrated && show3DProjection;
  const effectivePointDensity = calibrated ? pointDensity : 0;
  const imgW = stageGeom.imgW || camera.width || cameraImage.width || 0;
  const imgH = stageGeom.imgH || camera.height || cameraImage.height || 0;

  const matchedStickyTrack =
    inScene &&
    camera2DTemporalScope === "track" &&
    activeStickyTrack &&
    activeStickyTrack.ownerSensorRole === camera.role
      ? activeStickyTrack
      : null;

  const commitCameraAnnotationPayload = useCallback(
    async (payload: AnnotationPayload) => {
      const geomType = payload.geometry.type;
      const mode = lidarUnitMode(toolBindings, toolUnitForGeometryType(geomType), inScene);
      const temporalScope = mode === "both" ? camera2DTemporalScope : mode;
      const sticky = temporalScope === "track" ? matchedStickyTrack : null;
      const fullPayload: AnnotationPayload = {
        ...payload,
        ...(sticky ? { class_name: sticky.className, track_id: sticky.trackId } : {}),
        sensor_role: camera.role,
        sensor_visibility: "visible",
        temporal_scope: temporalScope,
      };
      const created = await createAnnotation.mutateAsync(fullPayload);
      onRecordHistory?.({ kind: "create", annotationId: created.id, payload: fullPayload });
      onRecordRecentClass(fullPayload.class_name);
      onSetActiveClass(fullPayload.class_name);
      onSelect2DIds([created.id]);
      return created;
    },
    [
      camera.role,
      camera2DTemporalScope,
      createAnnotation,
      inScene,
      matchedStickyTrack,
      onRecordHistory,
      onRecordRecentClass,
      onSelect2DIds,
      onSetActiveClass,
      toolBindings,
    ],
  );

  const beginManualCreation = useCallback(
    (drawing: NonNullable<PendingDrawing>, unitTool: Tool) => {
      if (readOnly) return;
      const toolUnitId = toolUnitForTool(unitTool);
      if (!toolBindings?.[toolUnitId]?.enabled) {
        pushToast({ msg: "当前 2D 工具未在项目中启用，请先在项目设置中开启", kind: "warning" });
        return;
      }
      const classes = classesForUnit(toolBindings, toolUnitId);
      if (classes.length === 0) {
        pushToast({ msg: "该工具单位尚未配置类别，请先在项目设置中添加类别", kind: "warning" });
        return;
      }
      const schema = attributeSchemaForUnit(toolBindings, toolUnitId);
      const stickyClass =
        matchedStickyTrack &&
        lidarUnitMode(toolBindings, toolUnitId, inScene) !== "frame" &&
        classes.includes(matchedStickyTrack.className)
          ? matchedStickyTrack.className
          : "";
      const preferredClass = stickyClass || (classes.includes(activeClass) ? activeClass : "");
      if (preferredClass) {
        const defaults = creationAttributeDefaults(schema, preferredClass);
        const missing = getMissingRequired(schema, preferredClass, defaults);
        if (missing.length === 0) {
          const draft: ManualCreationDraft = {
            id: randomId(),
            taskId,
            toolUnitId,
            className: preferredClass,
            attributes: defaults,
            requiredKeys: [],
            phase: "saving",
          };
          void commitCameraAnnotationPayload(manualDrawingPayload(drawing, draft)).catch((err) => {
            pushToast({
              msg: err instanceof Error ? err.message : "保存 2D 标注失败",
              kind: "error",
            });
          });
          return;
        }
        setPendingDrawing({
          ...drawing,
          creation: {
            id: randomId(),
            taskId,
            toolUnitId,
            className: preferredClass,
            attributes: defaults,
            requiredKeys: missing,
            phase: "attributes",
          },
        });
        return;
      }

      setPendingDrawing({
        ...drawing,
        creation: {
          id: randomId(),
          taskId,
          toolUnitId,
          className: "",
          attributes: {},
          requiredKeys: [],
          phase: "class",
        },
      });
    },
    [
      activeClass,
      commitCameraAnnotationPayload,
      inScene,
      matchedStickyTrack,
      pushToast,
      readOnly,
      taskId,
      toolBindings,
    ],
  );

  const handleCommitDrawing = useCallback(
    (geom: Geom) => {
      beginManualCreation({ kind: "bbox", geom }, "box");
    },
    [beginManualCreation],
  );

  const handleCommitRotatedBbox = useCallback(
    (geom: Geom) => {
      beginManualCreation({ kind: "rotated_bbox", geom }, "rotated-box");
    },
    [beginManualCreation],
  );

  const submitPolygon = useCallback(
    (pts: [number, number][]) => {
      if (pts.length < 3) {
        setPolygonDraftPoints([]);
        return;
      }
      if (!isSelfIntersecting(pts).ok) {
        pushToast({ msg: "多边形边不能自相交，请调整顶点后重试", kind: "warning" });
        return;
      }
      setPolygonDraftPoints([]);
      beginManualCreation({ kind: "polygon", geom: polygonBounds(pts), points: pts }, "polygon");
    },
    [beginManualCreation, pushToast, setPolygonDraftPoints],
  );

  const submitPolyline = useCallback(
    (pts: [number, number][]) => {
      if (pts.length < 2) {
        setPolygonDraftPoints([]);
        return;
      }
      setPolygonDraftPoints([]);
      beginManualCreation({ kind: "polyline", geom: polygonBounds(pts), points: pts }, "polyline");
    },
    [beginManualCreation, setPolygonDraftPoints],
  );

  const polygonHandle = useMemo<PolygonDraftHandle>(
    () => ({
      points: polygonDraftPoints,
      closed: true,
      addPoint: (pt) => setPolygonDraftPoints((prev) => [...prev, pt]),
      close: () => submitPolygon(getPolygonDraftPoints()),
      cancel: () => setPolygonDraftPoints([]),
    }),
    [getPolygonDraftPoints, polygonDraftPoints, setPolygonDraftPoints, submitPolygon],
  );

  const polylineHandle = useMemo<PolygonDraftHandle>(
    () => ({
      points: polygonDraftPoints,
      closed: false,
      addPoint: (pt) => setPolygonDraftPoints((prev) => [...prev, pt]),
      close: () => submitPolyline(getPolygonDraftPoints()),
      cancel: () => setPolygonDraftPoints([]),
    }),
    [getPolygonDraftPoints, polygonDraftPoints, setPolygonDraftPoints, submitPolyline],
  );

  const keypointNodeCount = keypointSchema?.nodes?.length ?? 0;

  const keypointHandle = useMemo<KeypointDraftHandle>(
    () => ({
      points: keypointDraftPoints,
      nodeCount: keypointNodeCount,
      addPoint: (kp) => {
        setKeypointDraftPoints((prev) => {
          const next = [...prev, kp];
          if (keypointNodeCount > 0 && next.length >= keypointNodeCount) {
            const visible = next
              .filter((point) => point.v > 0)
              .map((point) => [point.x, point.y] as [number, number]);
            const geom =
              visible.length > 0 ? polygonBounds(visible) : { x: kp.x, y: kp.y, w: 0.01, h: 0.01 };
            queueMicrotask(() => {
              setKeypointDraftPoints([]);
              beginManualCreation({ kind: "keypoint", geom, points: next }, "keypoint");
            });
          }
          return next;
        });
      },
      cancel: () => setKeypointDraftPoints([]),
    }),
    [beginManualCreation, keypointDraftPoints, keypointNodeCount],
  );

  const patchCameraAnnotation = useCallback(
    (id: string, payload: AnnotationUpdatePayload) => {
      const target = annotationById.get(id);
      if (!target) return;
      const before = buildBeforeUpdatePayload(target, payload);
      const etag = target.version != null ? `W/"${target.version}"` : undefined;
      updateAnnotation.mutate(
        { annotationId: id, payload, etag },
        {
          onSuccess: () => {
            onRecordHistory?.({
              kind: "update",
              annotationId: id,
              before,
              after: payload,
            });
          },
          onError: (err) => {
            pushToast({
              msg: err instanceof Error ? err.message : "更新 2D 标注失败",
              kind: "error",
            });
          },
        },
      );
    },
    [annotationById, onRecordHistory, pushToast, updateAnnotation],
  );

  const handleDeleteBox = useCallback(
    (id: string) => {
      if (readOnly) return;
      const target = annotationById.get(id);
      if (!target) return;
      const ownership = resolveCamera2DOwnershipKind(
        target,
        primarySceneTrackIds,
        primaryTrackIds,
        ownerSensorRoleByTrackId,
      );
      deleteAnnotation.mutate(id, {
        onSuccess: () => {
          onRecordHistory?.({ kind: "delete", annotation: target, ownership });
          onSelect2DIds(selected2DIds.filter((item) => item !== id));
        },
        onError: (err) => {
          pushToast({
            msg: err instanceof Error ? err.message : "删除 2D 标注失败",
            kind: "error",
          });
        },
      });
    },
    [
      annotationById,
      deleteAnnotation,
      onRecordHistory,
      onSelect2DIds,
      ownerSensorRoleByTrackId,
      primarySceneTrackIds,
      primaryTrackIds,
      pushToast,
      readOnly,
      selected2DIds,
    ],
  );

  const handleCommitMove = useCallback(
    (id: string, before: Geom, after: Geom) => {
      const target = annotationById.get(id);
      if (!target) return;
      const g = target.geometry;
      const dx = after.x - before.x;
      const dy = after.y - before.y;
      let nextGeometry: Geometry;
      if (g.type === "rotated_bbox") {
        nextGeometry = {
          ...g,
          cx: clampUnit(g.cx + dx),
          cy: clampUnit(g.cy + dy),
        };
      } else if (g.type === "polygon") {
        nextGeometry = {
          ...g,
          points: g.points.map(([px, py]) => [clampUnit(px + dx), clampUnit(py + dy)]),
          ...(g.holes
            ? {
                holes: g.holes.map((hole) =>
                  hole.map(
                    ([px, py]) => [clampUnit(px + dx), clampUnit(py + dy)] as [number, number],
                  ),
                ),
              }
            : {}),
        };
      } else if (g.type === "multi_polygon") {
        nextGeometry = {
          ...g,
          polygons: g.polygons.map((poly) => ({
            ...poly,
            points: poly.points.map(([px, py]) => [clampUnit(px + dx), clampUnit(py + dy)]),
            ...(poly.holes
              ? {
                  holes: poly.holes.map((hole) =>
                    hole.map(
                      ([px, py]) => [clampUnit(px + dx), clampUnit(py + dy)] as [number, number],
                    ),
                  ),
                }
              : {}),
          })),
        };
      } else if (g.type === "polyline") {
        nextGeometry = {
          ...g,
          points: g.points.map(([px, py]) => [clampUnit(px + dx), clampUnit(py + dy)]),
        };
      } else if (g.type === "keypoint") {
        nextGeometry = {
          ...g,
          points: g.points.map((pt) =>
            pt.v > 0 ? { ...pt, x: clampUnit(pt.x + dx), y: clampUnit(pt.y + dy) } : pt,
          ),
        };
      } else {
        nextGeometry = bboxGeom(after);
      }
      patchCameraAnnotation(id, { geometry: nextGeometry });
    },
    [annotationById, patchCameraAnnotation],
  );

  const handleCommitResize = useCallback(
    (id: string, _before: Geom, after: Geom) => {
      const target = annotationById.get(id);
      if (!target) return;
      if (target.geometry.type === "rotated_bbox") {
        patchCameraAnnotation(id, {
          geometry: {
            ...target.geometry,
            cx: after.x + after.w / 2,
            cy: after.y + after.h / 2,
            w: after.w,
            h: after.h,
          },
        });
        return;
      }
      patchCameraAnnotation(id, { geometry: bboxGeom(after) });
    },
    [annotationById, patchCameraAnnotation],
  );

  const handleCommitRotateBbox = useCallback(
    (id: string, _before: RotatedBboxGeometry, after: RotatedBboxGeometry) => {
      patchCameraAnnotation(id, { geometry: after });
    },
    [patchCameraAnnotation],
  );

  const handleCommitPolygonGeometry = useCallback(
    (id: string, _before: Pt[], after: Pt[]) => {
      const target = annotationById.get(id);
      if (!target) return;
      if (target.geometry.type === "polyline") {
        patchCameraAnnotation(id, { geometry: { type: "polyline", points: after } });
        return;
      }
      if (target.geometry.type === "multi_polygon") {
        const polygons = target.geometry.polygons;
        let primaryIdx = 0;
        for (let i = 1; i < polygons.length; i += 1) {
          if (polygons[i].points.length > polygons[primaryIdx].points.length) {
            primaryIdx = i;
          }
        }
        patchCameraAnnotation(id, {
          geometry: {
            type: "multi_polygon",
            polygons: polygons.map((poly, idx) =>
              idx === primaryIdx ? { ...poly, points: after } : poly,
            ),
          },
        });
        return;
      }
      patchCameraAnnotation(id, {
        geometry: {
          ...polygonGeom(after),
          ...(target.geometry.type === "polygon" && target.geometry.holes
            ? { holes: target.geometry.holes }
            : {}),
        },
      });
    },
    [annotationById, patchCameraAnnotation],
  );

  const handleCommitKeypointGeometry = useCallback(
    (id: string, _before: Keypoint[], after: Keypoint[]) => {
      patchCameraAnnotation(id, { geometry: keypointGeom(after) });
    },
    [patchCameraAnnotation],
  );

  const handlePatchShapeFlag = useCallback(
    (id: string, flag: "z_order" | "is_locked" | "is_hidden", value: number | boolean) => {
      patchCameraAnnotation(id, { [flag]: value });
    },
    [patchCameraAnnotation],
  );

  const handleChangeUserBoxClass = useCallback(
    (id: string) => {
      if (readOnly) return;
      const box = userBoxById.get(id);
      const raw = annotationById.get(id);
      if (!box || !raw) return;
      const ownership = resolveCamera2DOwnershipKind(
        raw,
        primarySceneTrackIds,
        primaryTrackIds,
        ownerSensorRoleByTrackId,
      );
      if (ownership === "linked-3d") {
        pushToast({ msg: "已关联 3D 轨迹，请在 3D 框上修改类别", kind: "warning" });
        return;
      }
      const unitId = raw.tool_unit_id ?? toolUnitForGeometryType(raw.geometry.type);
      setEditingClass({
        annotationId: id,
        geom: { x: box.x, y: box.y, w: box.w, h: box.h },
        currentClass: box.cls,
        toolUnitId: unitId,
      });
    },
    [
      annotationById,
      ownerSensorRoleByTrackId,
      primarySceneTrackIds,
      primaryTrackIds,
      pushToast,
      readOnly,
      userBoxById,
    ],
  );

  const handleSelectBox = useCallback(
    (id: string | null, opts?: { shift?: boolean }) => {
      if (!id) {
        onSelect2DIds([]);
        return;
      }
      if (opts?.shift) {
        onSelect2DIds(
          selected2DIds.includes(id)
            ? selected2DIds.filter((item) => item !== id)
            : [...selected2DIds, id],
        );
        return;
      }
      onSelect2DIds([id]);
    },
    [onSelect2DIds, selected2DIds],
  );

  const handlePendingPickClass = useCallback(
    (cls: string) => {
      if (!pendingDrawing?.creation) return;
      const draft = pendingDrawing.creation;
      const schema = attributeSchemaForUnit(toolBindings, draft.toolUnitId);
      const defaults = creationAttributeDefaults(schema, cls);
      const missing = getMissingRequired(schema, cls, defaults);
      if (missing.length === 0) {
        const nextDraft: ManualCreationDraft = {
          ...draft,
          className: cls,
          attributes: defaults,
          requiredKeys: [],
          phase: "saving",
        };
        setPendingDrawing({ ...pendingDrawing, creation: nextDraft });
        void commitCameraAnnotationPayload(manualDrawingPayload(pendingDrawing, nextDraft))
          .then(() => {
            setPendingDrawing(null);
          })
          .catch((err) => {
            setPendingDrawing({
              ...pendingDrawing,
              creation: {
                ...nextDraft,
                phase: "error",
                error: err instanceof Error ? err.message : "保存 2D 标注失败",
              },
            });
          });
        return;
      }
      setPendingDrawing({
        ...pendingDrawing,
        creation: {
          ...draft,
          className: cls,
          attributes: defaults,
          requiredKeys: missing,
          phase: "attributes",
          error: undefined,
        },
      });
    },
    [commitCameraAnnotationPayload, pendingDrawing, toolBindings],
  );

  const handlePendingSubmit = useCallback(() => {
    if (!pendingDrawing?.creation) return;
    const draft = pendingDrawing.creation;
    if (!draft.className) return;
    const schema = attributeSchemaForUnit(toolBindings, draft.toolUnitId);
    const missing = getMissingRequired(schema, draft.className, draft.attributes);
    if (missing.length > 0) {
      const labelByKey = new Map(
        (schema.fields ?? []).map((field) => [field.key, field.label || field.key]),
      );
      setPendingDrawing({
        ...pendingDrawing,
        creation: {
          ...draft,
          requiredKeys: missing,
          phase: "attributes",
          error: `请填写必填属性：${missing.map((key) => labelByKey.get(key) ?? key).join("、")}`,
        },
      });
      return;
    }
    const savingDraft: ManualCreationDraft = { ...draft, phase: "saving", error: undefined };
    setPendingDrawing({ ...pendingDrawing, creation: savingDraft });
    void commitCameraAnnotationPayload(manualDrawingPayload(pendingDrawing, savingDraft))
      .then(() => {
        setPendingDrawing(null);
      })
      .catch((err) => {
        setPendingDrawing({
          ...pendingDrawing,
          creation: {
            ...savingDraft,
            phase: "error",
            error: err instanceof Error ? err.message : "保存 2D 标注失败",
          },
        });
      });
  }, [commitCameraAnnotationPayload, pendingDrawing, toolBindings]);

  const effectiveKeyboardEnabled = active && (keyboardEnabled ?? active);

  useEffect(() => {
    if (!effectiveKeyboardEnabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (isWorkbenchInteractionBlocked(event)) return;
      if (isEditableTarget(event.target)) return;
      const key = event.key;
      const lower = key.toLowerCase();

      if (key === "Escape") {
        if (seedMode) {
          event.preventDefault();
          setSeedMode(false);
          setSeedDrag(null);
          return;
        }
        if (pendingDrawing) {
          event.preventDefault();
          setPendingDrawing(null);
          return;
        }
        if (editingClass) {
          event.preventDefault();
          setEditingClass(null);
          return;
        }
        if (polygonDraftPoints.length > 0) {
          event.preventDefault();
          setPolygonDraftPoints([]);
          return;
        }
        if (keypointDraftPoints.length > 0) {
          event.preventDefault();
          setKeypointDraftPoints([]);
          return;
        }
        if (selected2DIds.length > 0) {
          event.preventDefault();
          onSelect2DIds([]);
          return;
        }
        if (matchedStickyTrack && onDetachStickyTrack) {
          event.preventDefault();
          onDetachStickyTrack();
        }
        return;
      }

      if (pendingDrawing || editingClass) return;

      if (key === "Enter" && polygonDraftPoints.length > 0) {
        event.preventDefault();
        if (tool === "polyline") submitPolyline(getPolygonDraftPoints());
        else submitPolygon(getPolygonDraftPoints());
        return;
      }

      if (key === "Backspace" && polygonDraftPoints.length > 0) {
        event.preventDefault();
        setPolygonDraftPoints((prev) => prev.slice(0, -1));
        return;
      }

      if (key === "Backspace" && keypointDraftPoints.length > 0) {
        event.preventDefault();
        setKeypointDraftPoints((prev) => prev.slice(0, -1));
        return;
      }

      if (!event.ctrlKey && !event.metaKey && !event.altKey) {
        if (lower === "s" && canSeed3D) {
          event.preventDefault();
          setSeedMode((prev) => !prev);
          setSeedDrag(null);
          return;
        }
        if (lower === "v" && seedMode) {
          event.preventDefault();
          setSeedMode(false);
          setSeedDrag(null);
          return;
        }

        if ((key === "Delete" || key === "Backspace") && selectedId && !readOnly) {
          event.preventDefault();
          handleDeleteBox(selectedId);
          return;
        }

        if (lower === "c" && selectedId && !readOnly) {
          event.preventDefault();
          handleChangeUserBoxClass(selectedId);
          return;
        }

        if (lower === "h" && selectedId && !readOnly) {
          const box = userBoxById.get(selectedId);
          if (box) {
            event.preventDefault();
            handlePatchShapeFlag(selectedId, "is_hidden", !box.is_hidden);
          }
          return;
        }

        if (lower === "l" && selectedId && !readOnly) {
          const box = userBoxById.get(selectedId);
          if (box) {
            event.preventDefault();
            handlePatchShapeFlag(selectedId, "is_locked", !box.is_locked);
          }
          return;
        }

        if (
          selectedId &&
          !readOnly &&
          imgW > 0 &&
          imgH > 0 &&
          (key === "ArrowLeft" || key === "ArrowRight" || key === "ArrowUp" || key === "ArrowDown")
        ) {
          const box = userBoxById.get(selectedId);
          if (box && !box.is_locked) {
            event.preventDefault();
            const stepPx = event.shiftKey ? 10 : 1;
            const dx = (key === "ArrowRight" ? stepPx : key === "ArrowLeft" ? -stepPx : 0) / imgW;
            const dy = (key === "ArrowDown" ? stepPx : key === "ArrowUp" ? -stepPx : 0) / imgH;
            const before: Geom = { x: box.x, y: box.y, w: box.w, h: box.h };
            const after: Geom = {
              x: clampUnit(box.x + dx),
              y: clampUnit(box.y + dy),
              w: box.w,
              h: box.h,
            };
            handleCommitMove(selectedId, before, after);
          }
        }
      }
    };

    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [
    effectiveKeyboardEnabled,
    canSeed3D,
    editingClass,
    getPolygonDraftPoints,
    handleChangeUserBoxClass,
    handleCommitMove,
    handleDeleteBox,
    handlePatchShapeFlag,
    imgH,
    imgW,
    keypointDraftPoints.length,
    matchedStickyTrack,
    onDetachStickyTrack,
    onSelect2DIds,
    pendingDrawing,
    polygonDraftPoints.length,
    readOnly,
    seedMode,
    selected2DIds.length,
    selectedId,
    setPolygonDraftPoints,
    submitPolygon,
    submitPolyline,
    tool,
    userBoxById,
  ]);

  const toNaturalPixel = useCallback(
    (clientX: number, clientY: number): { x: number; y: number } | null => {
      const el = stageHostRef.current;
      if (!el || imgW <= 0 || imgH <= 0 || vp.scale <= 0) return null;
      const rect = el.getBoundingClientRect();
      const natX = (clientX - rect.left - vp.tx) / vp.scale;
      const natY = (clientY - rect.top - vp.ty) / vp.scale;
      return {
        x: Math.max(0, Math.min(imgW, natX)),
        y: Math.max(0, Math.min(imgH, natY)),
      };
    },
    [imgH, imgW, vp.scale, vp.tx, vp.ty],
  );

  const handleSeedPointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (!seedMode || !canSeed3D || seedBoxSaving || event.button !== 0) return;
      const pt = toNaturalPixel(event.clientX, event.clientY);
      if (!pt) return;
      event.preventDefault();
      event.stopPropagation();
      event.currentTarget.setPointerCapture(event.pointerId);
      setSeedDrag({
        pointerId: event.pointerId,
        sx: pt.x,
        sy: pt.y,
        cx: pt.x,
        cy: pt.y,
      });
    },
    [canSeed3D, seedBoxSaving, seedMode, toNaturalPixel],
  );

  const handleSeedPointerMove = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (!seedDrag || seedDrag.pointerId !== event.pointerId) return;
      const pt = toNaturalPixel(event.clientX, event.clientY);
      if (!pt) return;
      setSeedDrag((prev) => (prev ? { ...prev, cx: pt.x, cy: pt.y } : prev));
    },
    [seedDrag, toNaturalPixel],
  );

  const handleSeedPointerUp = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (!seedDrag || seedDrag.pointerId !== event.pointerId) return;
      event.preventDefault();
      event.stopPropagation();
      const pt = toNaturalPixel(event.clientX, event.clientY);
      const endX = pt ? pt.x : seedDrag.cx;
      const endY = pt ? pt.y : seedDrag.cy;
      const rect = normalizeRect(seedDrag.sx, seedDrag.sy, endX, endY);
      setSeedDrag(null);
      if (
        camera.calibration &&
        onSeedBox &&
        !seedBoxSaving &&
        rect.x1 - rect.x0 >= MIN_SEED_DRAG_PX &&
        rect.y1 - rect.y0 >= MIN_SEED_DRAG_PX
      ) {
        onSeedBox(rect, camera.calibration);
      }
    },
    [camera.calibration, onSeedBox, seedBoxSaving, seedDrag, toNaturalPixel],
  );

  const pendingAnchor = useMemo(() => {
    if (!pendingDrawing) return { left: 160, top: 120 };
    const rect = stageHostRef.current?.getBoundingClientRect();
    const baseLeft = rect?.left ?? 0;
    const baseTop = rect?.top ?? 0;
    return {
      left: baseLeft + pendingDrawing.geom.x * imgW * vp.scale + vp.tx,
      top: baseTop + (pendingDrawing.geom.y + pendingDrawing.geom.h) * imgH * vp.scale + vp.ty + 8,
    };
  }, [imgH, imgW, pendingDrawing, vp.scale, vp.tx, vp.ty]);

  const seedOverlayLayer = useMemo(() => {
    if (!seedDrag) return null;
    const x = Math.min(seedDrag.sx, seedDrag.cx);
    const y = Math.min(seedDrag.sy, seedDrag.cy);
    const width = Math.abs(seedDrag.cx - seedDrag.sx);
    const height = Math.abs(seedDrag.cy - seedDrag.sy);
    const inv = 1 / Math.max(vp.scale, 0.05);
    return (
      <Layer name="camera-seed3d-preview" listening={false}>
        <Rect
          x={x}
          y={y}
          width={width}
          height={height}
          stroke="#38bdf8"
          strokeWidth={2 * inv}
          dash={[6 * inv, 4 * inv]}
          fill="rgba(56, 189, 248, 0.14)"
          listening={false}
          perfectDrawEnabled={false}
        />
      </Layer>
    );
  }, [seedDrag, vp.scale]);

  const cyclePointDensity = useCallback(() => {
    setPointDensity((current) => {
      const idx = POINT_DENSITY_STEPS.indexOf(current);
      return POINT_DENSITY_STEPS[(idx + 1) % POINT_DENSITY_STEPS.length];
    });
  }, []);

  const pickProjection = useRef<((x: number, y: number) => string | null) | null>(null);
  const gpuBoxesProjectionActive = camera3dGpuBackend === "active";
  const gpuPointProjectionActive = gpuBoxesProjectionActive && sharedPointSnapshot !== null;

  const camera3dProjectionInput = useMemo<MediaGpuCamera3DProjectionInput | null>(() => {
    const density = pointCloudRevision === -1 ? 0 : effectivePointDensity;
    if (!currentImageReady || !camera.calibration || (!effectiveShow3D && density <= 0)) {
      return null;
    }
    return {
      calibration: camera.calibration,
      boxes: sceneBoxes,
      highlightedIds: highlighted3DBoxIds,
      showBoxes: effectiveShow3D,
      sharedPointSnapshot,
      pointDensity: density,
      liveDraftPsrStore,
    };
  }, [
    camera.calibration,
    currentImageReady,
    effectivePointDensity,
    effectiveShow3D,
    highlighted3DBoxIds,
    liveDraftPsrStore,
    pointCloudRevision,
    sceneBoxes,
    sharedPointSnapshot,
  ]);

  const fallbackPointPositions = useMemo(() => {
    if (!currentImageReady || gpuPointProjectionActive || effectivePointDensity <= 0) return null;
    return pointCloudRevision === -1 ? null : (pointPositions ?? getPointPositions?.() ?? null);
  }, [
    currentImageReady,
    effectivePointDensity,
    getPointPositions,
    gpuPointProjectionActive,
    pointCloudRevision,
    pointPositions,
  ]);

  const handleSelectProjection = useCallback(
    (x: number, y: number) => {
      if (!currentImageReady || !onSelect3DBox || !effectiveShow3D || playbackActive || seedMode) {
        return false;
      }
      const id = gpuBoxesProjectionActive
        ? camera.calibration
          ? pickNearClippedProjectedBox(
              sceneBoxes,
              liveDraftPsrStore?.get() ?? null,
              camera.calibration,
              x,
              y,
            )
          : null
        : (pickProjection.current?.(x, y) ?? null);
      if (!id) return false;
      onSelect3DBox(id);
      return true;
    },
    [
      camera.calibration,
      currentImageReady,
      effectiveShow3D,
      gpuBoxesProjectionActive,
      liveDraftPsrStore,
      onSelect3DBox,
      playbackActive,
      sceneBoxes,
      seedMode,
    ],
  );

  const projectionLayer = useMemo(() => {
    const showFallbackBoxes = !gpuBoxesProjectionActive && effectiveShow3D;
    const showFallbackPoints = !gpuPointProjectionActive && fallbackPointPositions !== null;
    if (!currentImageReady || (!showFallbackBoxes && !showFallbackPoints)) return null;
    return (
      <Camera3DProjectionKonvaLayer
        pickRef={pickProjection}
        calibration={camera.calibration}
        boxes={sceneBoxes}
        highlightedIds={highlighted3DBoxIds}
        showBoxes={showFallbackBoxes}
        pointPositions={fallbackPointPositions}
        pointDensity={effectivePointDensity}
        imageWidth={imgW}
        imageHeight={imgH}
        scale={vp.scale}
        liveDraftPsrStore={liveDraftPsrStore}
      />
    );
  }, [
    camera.calibration,
    currentImageReady,
    effectivePointDensity,
    effectiveShow3D,
    fallbackPointPositions,
    gpuBoxesProjectionActive,
    gpuPointProjectionActive,
    highlighted3DBoxIds,
    imgH,
    imgW,
    liveDraftPsrStore,
    sceneBoxes,
    vp.scale,
  ]);

  const activeDraft = pendingDrawing?.creation;
  const pendingClasses = useMemo(
    () => (activeDraft ? classesForUnit(toolBindings, activeDraft.toolUnitId) : []),
    [activeDraft, toolBindings],
  );
  const pendingSchema = useMemo(
    () =>
      activeDraft ? attributeSchemaForUnit(toolBindings, activeDraft.toolUnitId) : { fields: [] },
    [activeDraft, toolBindings],
  );

  const editingClasses = useMemo(() => {
    if (!editingClass?.toolUnitId) return [];
    return classesForUnit(
      toolBindings,
      editingClass.toolUnitId as Parameters<typeof classesForUnit>[1],
    );
  }, [editingClass, toolBindings]);

  const seedDisabledReason = !calibrated
    ? "该相机未标定，无法从 2D 框反投影种 3D 框"
    : readOnly
      ? "只读模式不可种框"
      : !boxPlaceClass
        ? "项目未配置 3D 立体框类别"
        : "从 2D 框反投影种 3D 框 (S)";

  const cameraScaleRange = useMemo(
    () =>
      fitAwareScaleRange(stageGeom.vpSize.w, stageGeom.vpSize.h, stageGeom.imgW, stageGeom.imgH),
    [stageGeom.imgH, stageGeom.imgW, stageGeom.vpSize.h, stageGeom.vpSize.w],
  );
  const handleZoomIn = useCallback(() => {
    setVp((cur) =>
      zoomViewportAroundCenter(
        cur,
        clampScale(cur.scale * 1.2, cameraScaleRange),
        stageGeom.vpSize,
      ),
    );
  }, [cameraScaleRange, setVp, stageGeom.vpSize]);
  const handleZoomOut = useCallback(() => {
    setVp((cur) =>
      zoomViewportAroundCenter(
        cur,
        clampScale(cur.scale / 1.2, cameraScaleRange),
        stageGeom.vpSize,
      ),
    );
  }, [cameraScaleRange, setVp, stageGeom.vpSize]);
  const handleZoomPreset = useCallback(
    (targetScale: number) => {
      const clamped = clampScale(targetScale, cameraScaleRange);
      setVp(
        fitZoomPresetViewport(clamped, stageGeom.vpSize, {
          w: stageGeom.imgW,
          h: stageGeom.imgH,
        }),
      );
    },
    [cameraScaleRange, setVp, stageGeom.imgH, stageGeom.imgW, stageGeom.vpSize],
  );
  const handleFit = useCallback(() => {
    setLocalFitTick((value) => value + 1);
  }, []);

  const focusStateRef = useRef({ userBoxes, stageGeom, setVp });
  focusStateRef.current = { userBoxes, stageGeom, setVp };
  useEffect(() => {
    if (!active || !focusSelectionEnabled || !selectedId) return;
    const { userBoxes: boxes, stageGeom: geom, setVp: setViewport } = focusStateRef.current;
    const { imgW: width, imgH: height, vpSize } = geom;
    if (!width || !height || !vpSize.w || !vpSize.h) return;
    const box = boxes.find((item) => item.id === selectedId);
    if (!box) return;
    const cx = (box.x + box.w / 2) * width;
    const cy = (box.y + box.h / 2) * height;
    const objMaxDimPx = Math.max(box.w * width, box.h * height, 1);
    setViewport((cur) => {
      let scale = cur.scale;
      if (focusSelectionBehavior === "zoom" && objMaxDimPx * scale < 48) {
        scale = clampScale(140 / objMaxDimPx);
      }
      const margin = 48;
      const screenCx = cx * scale + cur.tx;
      const screenCy = cy * scale + cur.ty;
      const outOfView =
        screenCx < margin ||
        screenCx > vpSize.w - margin ||
        screenCy < margin ||
        screenCy > vpSize.h - margin;
      if (focusSelectionBehavior !== "center" && !outOfView && scale === cur.scale) return cur;
      return { scale, tx: vpSize.w / 2 - cx * scale, ty: vpSize.h / 2 - cy * scale };
    });
  }, [active, focusSelectionBehavior, focusSelectionEnabled, selectedId]);

  const renderDisplayControl = useCallback(
    (
      controlId: ViewportDisplayControlId,
      { inPopover, controlId: domId }: { inPopover: boolean; controlId?: string },
    ) => {
      switch (controlId) {
        case "camera3DProjection":
          if (inPopover) {
            return (
              <Switch
                id={domId}
                size="sm"
                checked={effectiveShow3D}
                disabled={!calibrated}
                aria-label={domId ? undefined : "3D 投影"}
                title={calibrated ? "叠加 3D 立体框投影" : "该相机未标定，无法叠加 3D 投影"}
                onCheckedChange={(checked) => setShow3DProjection(checked)}
                data-testid="camera-2d-toggle-3d-projection-switch"
              />
            );
          }
          return (
            <ViewportHeaderToggle
              active={effectiveShow3D}
              disabled={!calibrated}
              testId="camera-2d-toggle-3d-projection"
              ariaLabel="3D 投影"
              title={calibrated ? "叠加 3D 立体框投影" : "该相机未标定，无法叠加 3D 投影"}
              onClick={() => setShow3DProjection((v) => !v)}
            >
              <Cuboid className="size-3.5" aria-hidden="true" />
              <span>3D 投影</span>
            </ViewportHeaderToggle>
          );
        case "cameraPointDensity":
          if (inPopover) {
            return (
              <DisplaySegmentedChoice
                ariaLabel="投影点云密度"
                value={effectivePointDensity}
                columns={4}
                options={([0, 25, 50, 100] as const).map((density) => ({
                  value: density,
                  label: density === 0 ? "关闭" : `${density}%`,
                  disabled: !calibrated,
                }))}
                onChange={(density) => setPointDensity(density)}
              />
            );
          }
          return (
            <ViewportHeaderToggle
              active={effectivePointDensity > 0}
              disabled={!calibrated}
              testId="camera-2d-cycle-point-density"
              ariaLabel="投影点云"
              title={
                calibrated
                  ? "切换投影点云密度 (0% / 25% / 50% / 100%)"
                  : "该相机未标定，无法投影点云"
              }
              onClick={cyclePointDensity}
            >
              <Sparkles className="size-3.5" aria-hidden="true" />
              <span>投影点云</span>
              <span className="font-sans tabular-nums">{effectivePointDensity}%</span>
            </ViewportHeaderToggle>
          );
        case "cameraSeed3D":
          if (inPopover) {
            return (
              <Switch
                id={domId}
                size="sm"
                checked={seedMode}
                disabled={!canSeed3D}
                aria-label={domId ? undefined : "3D 种框 (S)"}
                title={seedDisabledReason}
                onCheckedChange={(checked) => {
                  setSeedMode(checked);
                  setSeedDrag(null);
                }}
                data-testid="camera-2d-toggle-seed3d-switch"
              />
            );
          }
          return (
            <ViewportHeaderToggle
              active={seedMode}
              disabled={!canSeed3D}
              testId="camera-2d-toggle-seed3d"
              ariaLabel="3D 种框 (S)"
              title={seedDisabledReason}
              onClick={() => {
                setSeedMode((prev) => !prev);
                setSeedDrag(null);
              }}
            >
              <PackagePlus className="size-3.5" aria-hidden="true" />
              <span>3D 种框</span>
            </ViewportHeaderToggle>
          );
        case "cameraAlign3D":
          if (inPopover) {
            return (
              <button
                id={domId}
                type="button"
                disabled={!calibrated || !onAlign3DView}
                title={calibrated ? "将 3D 视口对齐到此相机视角" : "该相机未标定，无法对齐 3D 视角"}
                onClick={() => onAlign3DView?.()}
                className={POPOVER_ACTION_BTN}
              >
                对齐视角
              </button>
            );
          }
          return (
            <ViewportHeaderToggle
              active={false}
              disabled={!calibrated || !onAlign3DView}
              testId="camera-2d-align-3d"
              ariaLabel="对齐 3D 视角"
              title={calibrated ? "将 3D 视口对齐到此相机视角" : "该相机未标定，无法对齐 3D 视角"}
              onClick={() => onAlign3DView?.()}
            >
              <Compass className="size-3.5" aria-hidden="true" />
              <span>对齐 3D</span>
            </ViewportHeaderToggle>
          );
        case "cameraCalibration":
          if (!onOpenCalibration || calibrationRevision == null) return null;
          if (inPopover) {
            return (
              <button
                id={domId}
                type="button"
                title="查看或微调相机标定参数"
                onClick={onOpenCalibration}
                className={POPOVER_ACTION_BTN}
              >
                <span className="font-sans tabular-nums">调整 · R{calibrationRevision}</span>
              </button>
            );
          }
          return (
            <ViewportHeaderToggle
              active={false}
              testId="camera-2d-open-calibration"
              ariaLabel="相机标定参数"
              title="查看或微调相机标定参数"
              onClick={onOpenCalibration}
            >
              <Aperture className="size-3.5" aria-hidden="true" />
              <span className="font-sans tabular-nums">标定 · R{calibrationRevision}</span>
            </ViewportHeaderToggle>
          );
        case "fillOpacity":
          return (
            <FillOpacityDisplayControl
              value={workbenchConfig.common.fillOpacity}
              onChange={(fillOpacity) => onWorkbenchConfigChange({ common: { fillOpacity } })}
              inPopover={inPopover}
              controlId={domId}
            />
          );
        case "strokeWidth":
          return (
            <StrokeWidthDisplayControl
              value={workbenchConfig.common.strokeWidth}
              onChange={(strokeWidth) => onWorkbenchConfigChange({ common: { strokeWidth } })}
              inPopover={inPopover}
              controlId={domId}
            />
          );
        case "objectColorMode":
          return <ObjectColorModeDisplayControl inPopover={inPopover} />;
        case "labelOverlay":
          return (
            <LabelOverlayDisplayControl
              common={workbenchConfig.common}
              onConfigChange={onWorkbenchConfigChange}
              inPopover={inPopover}
            />
          );
        case "mediaEnhance":
          return (
            <MediaEnhanceDisplayControl
              image={workbenchConfig.image}
              lockedFields={lockedFields}
              onConfigChange={onWorkbenchConfigChange}
              inPopover={inPopover}
            />
          );
        case "pixelSampling":
          return (
            <PixelSamplingDisplayControl
              smoothImage={workbenchConfig.image.smoothImage}
              lockedFields={lockedFields}
              inPopover={inPopover}
              controlId={domId}
              onToggle={() =>
                onWorkbenchConfigChange({
                  image: { smoothImage: !workbenchConfig.image.smoothImage },
                })
              }
            />
          );
        case "gridOverlay":
          return (
            <SnapGridDisplayControl
              enabled={workbenchConfig.image.snapToGrid}
              lockedFields={lockedFields}
              inPopover={inPopover}
              controlId={domId}
              onToggle={() =>
                onWorkbenchConfigChange({
                  image: { snapToGrid: !workbenchConfig.image.snapToGrid },
                })
              }
            />
          );
        case "focusSelection":
          return (
            <FocusSelectionDisplayControl
              enabled={workbenchConfig.common.focusSelectionEnabled}
              onSetEnabled={(enabled) =>
                onWorkbenchConfigChange({
                  common: { focusSelectionEnabled: enabled },
                })
              }
              inPopover={inPopover}
            />
          );
        case "minimap":
          return (
            <MinimapDisplayControl
              visible={showMinimap}
              inPopover={inPopover}
              controlId={domId}
              onToggle={() => setShowMinimap((prev) => !prev)}
            />
          );
        default:
          return null;
      }
    },
    [
      calibrated,
      calibrationRevision,
      canSeed3D,
      cyclePointDensity,
      effectivePointDensity,
      effectiveShow3D,
      lockedFields,
      onAlign3DView,
      onOpenCalibration,
      onWorkbenchConfigChange,
      seedDisabledReason,
      seedMode,
      showMinimap,
      workbenchConfig.common,
      workbenchConfig.image,
    ],
  );

  return (
    <div
      data-testid="camera-2d-stage"
      data-camera-role={camera.role}
      className="flex h-full min-h-0 flex-1 flex-col bg-background"
    >
      <ViewportDisplayHeader
        surface="camera-2d"
        userId={userId}
        renderControl={renderDisplayControl}
        contextSlot={trackContextSlot}
        trailingSlot={
          <ViewportZoomControl
            scale={vp.scale}
            onZoomOut={handleZoomOut}
            onZoomIn={handleZoomIn}
            onFit={handleFit}
            onZoomPreset={handleZoomPreset}
          />
        }
      />

      {!hasEnabled2DUnits && !readOnly && (
        <div
          role="status"
          data-testid="camera-2d-no-tools-banner"
          className="flex min-h-(--sc-ctrl-h-sm) shrink-0 items-center justify-between gap-2 border-b border-border bg-muted/40 px-3 text-xs text-muted-foreground"
        >
          <span>
            当前点云项目尚未启用 2D 相机矢量工具单位，启用后即可在相机画面中绘制 2D 标注。
          </span>
          {onOpenProjectToolSettings && projectId && (
            <button
              type="button"
              onClick={onOpenProjectToolSettings}
              className="inline-flex h-(--sc-ctrl-h-xs) shrink-0 items-center gap-1 rounded-sm px-2 text-xs leading-none font-medium text-foreground underline-offset-2 hover:bg-hover hover:underline"
            >
              <span>前往项目设置启用</span>
              <Icon name="arrowRight" size={12} />
            </button>
          )}
        </div>
      )}

      <div ref={stageHostRef} className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        <ImageStage
          gpuDomain="3d-multimodal"
          mediaEnhance={mediaEnhance}
          camera3dProjectionInput={camera3dProjectionInput}
          onCamera3DProjectionBackendChange={setCamera3dGpuBackend}
          fileUrl={cameraImage.url ?? null}
          onImageLoadedIdentityChange={setLoadedImageUrl}
          imageWidth={camera.width ?? cameraImage.width ?? null}
          imageHeight={camera.height ?? cameraImage.height ?? null}
          tool={seedMode ? "select" : tool}
          activeClass={activeClass}
          selectedId={selectedId}
          selectedIds={selected2DIds}
          userBoxes={userBoxes}
          aiBoxes={EMPTY_AI_BOXES}
          spacePan={spacePan}
          vp={vp}
          setVp={setVp}
          fitTick={fitTick + localFitTick}
          readOnly={readOnly || seedMode}
          pendingDrawing={pendingDrawing}
          onSelectBox={handleSelectBox}
          onDeleteUserBox={handleDeleteBox}
          onChangeUserBoxClass={handleChangeUserBoxClass}
          onPatchShapeFlag={handlePatchShapeFlag}
          onCommitDrawing={handleCommitDrawing}
          onCommitRotatedBbox={handleCommitRotatedBbox}
          onCommitRotateBbox={handleCommitRotateBbox}
          onCommitMove={handleCommitMove}
          onCommitResize={handleCommitResize}
          onCommitPolygonGeometry={handleCommitPolygonGeometry}
          onCommitKeypointGeometry={handleCommitKeypointGeometry}
          onCursorMove={onCursorMove ?? NOOP_CURSOR}
          onStageGeometry={setStageGeom}
          polygonDraft={tool === "polyline" ? polylineHandle : polygonHandle}
          keypointDraft={keypointHandle}
          keypointSchema={keypointSchema}
          projectRenderingConfig={projectRenderingConfig}
          underlayLayers={projectionLayer}
          onSelectUnderlay={handleSelectProjection}
          overlayLayers={seedOverlayLayer}
          overlay={
            showMinimap && stageGeom.imgW > 0 && stageGeom.vpSize.w > 0 ? (
              <Minimap
                imgW={stageGeom.imgW}
                imgH={stageGeom.imgH}
                vpSize={stageGeom.vpSize}
                vp={vp}
                setVp={setVp}
                thumbnailUrl={cameraImage.url ?? null}
                fileUrl={cameraImage.url ?? null}
                bottom={12}
              />
            ) : undefined
          }
        />

        {currentImageReady && gpuBoxesProjectionActive && effectiveShow3D && camera.calibration && (
          <Camera3DProjectionLabelsOverlay
            calibration={camera.calibration}
            boxes={sceneBoxes}
            highlightedIds={highlighted3DBoxIds}
            liveDraftPsrStore={liveDraftPsrStore}
            canvasWidth={stageGeom.vpSize.w}
            canvasHeight={stageGeom.vpSize.h}
            panX={vp.tx}
            panY={vp.ty}
            scale={vp.scale}
          />
        )}

        {seedMode && canSeed3D && (
          <div
            data-testid="camera-2d-seed3d-overlay"
            aria-disabled={seedBoxSaving ? "true" : undefined}
            onPointerDown={handleSeedPointerDown}
            onPointerMove={handleSeedPointerMove}
            onPointerUp={handleSeedPointerUp}
            onPointerCancel={() => setSeedDrag(null)}
            className={
              seedBoxSaving
                ? "absolute inset-0 z-local-2 cursor-wait touch-none"
                : "absolute inset-0 z-local-2 cursor-crosshair touch-none"
            }
          >
            <div className="pointer-events-none absolute left-3 top-3 rounded-sm border border-border bg-card/90 px-2 py-1 text-xs leading-none text-foreground">
              {seedBoxSaving
                ? "正在保存 3D 框…"
                : "拖拽 2D 框以反投影生成 3D 立体框 · Esc / V 退出"}
            </div>
          </div>
        )}

        {activeDraft && (
          <ManualCreationPopover
            id={activeDraft.id}
            anchor={pendingAnchor}
            classes={pendingClasses}
            recent={recentClasses}
            className={activeDraft.className}
            schema={pendingSchema}
            attributes={activeDraft.attributes}
            requiredKeys={activeDraft.requiredKeys}
            phase={activeDraft.phase}
            error={activeDraft.error}
            onPickClass={handlePendingPickClass}
            onChangeAttributes={(next) =>
              setPendingDrawing((prev) =>
                prev?.creation
                  ? { ...prev, creation: { ...prev.creation, attributes: next, error: undefined } }
                  : prev,
              )
            }
            onSubmit={handlePendingSubmit}
            onCancel={() => setPendingDrawing(null)}
            onOutside={() => setPendingDrawing(null)}
          />
        )}

        {editingClass && editingClasses.length > 0 && (
          <ClassPickerPopover
            classes={editingClasses}
            recent={recentClasses}
            defaultClass={editingClass.currentClass}
            title="修改类别"
            geom={editingClass.geom}
            imgW={imgW}
            imgH={imgH}
            vp={vp}
            onPick={(cls) => {
              patchCameraAnnotation(editingClass.annotationId, { class_name: cls });
              onRecordRecentClass(cls);
              setEditingClass(null);
            }}
            onCancel={() => setEditingClass(null)}
          />
        )}

        {!cameraImage.url && !cameraImage.failed && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center text-sm text-muted-foreground">
            正在加载相机画面…
          </div>
        )}

        {cameraImage.failed && (
          <div className="absolute inset-0 flex items-center justify-center text-sm text-muted-foreground">
            <span>相机画面加载失败</span>
          </div>
        )}
      </div>
    </div>
  );
}

export const Camera2DStage = memo(Camera2DStageImpl, (prev, next) => {
  if (!prev.active && !next.active) return true;
  if (prev.active !== next.active) return false;
  if (prev.keyboardEnabled !== next.keyboardEnabled) return false;
  return (
    prev.taskId === next.taskId &&
    prev.projectId === next.projectId &&
    prev.camera === next.camera &&
    prev.calibrationRevision === next.calibrationRevision &&
    prev.tool === next.tool &&
    prev.activeClass === next.activeClass &&
    prev.toolBindings === next.toolBindings &&
    prev.projectRenderingConfig === next.projectRenderingConfig &&
    prev.cameraAnnotations === next.cameraAnnotations &&
    prev.sceneBoxes === next.sceneBoxes &&
    prev.liveDraftPsrStore === next.liveDraftPsrStore &&
    prev.highlighted3DBoxIds === next.highlighted3DBoxIds &&
    prev.pointPositions === next.pointPositions &&
    prev.getPointPositions === next.getPointPositions &&
    prev.pointCloudRevision === next.pointCloudRevision &&
    prev.sharedPointSnapshot === next.sharedPointSnapshot &&
    prev.camera2DTemporalScope === next.camera2DTemporalScope &&
    prev.inScene === next.inScene &&
    prev.playbackActive === next.playbackActive &&
    prev.activeStickyTrack === next.activeStickyTrack &&
    prev.readOnly === next.readOnly &&
    prev.spacePan === next.spacePan &&
    prev.fitTick === next.fitTick &&
    prev.recentClasses === next.recentClasses &&
    prev.boxPlaceClass === next.boxPlaceClass &&
    prev.selected2DIds === next.selected2DIds &&
    prev.onSelect3DBox === next.onSelect3DBox &&
    prev.primarySceneTrackIds === next.primarySceneTrackIds &&
    prev.primaryTrackIds === next.primaryTrackIds &&
    prev.ownerSensorRoleByTrackId === next.ownerSensorRoleByTrackId &&
    prev.trackContextSlot === next.trackContextSlot
  );
});
