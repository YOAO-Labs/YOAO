import type { ProposalCandidateItemV1 } from "@/api/pluginUi";
import type { ActivePluginHeatmap } from "../state/useWorkbenchPluginBridge";
import { CopyableError } from "@/components/ui/CopyableError";
import type { CommitPolygonSlice } from "./usePolygonSlice";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { Stage, Layer, Image as KonvaImage, Line, Rect } from "react-konva";
import type Konva from "konva";
import type { Annotation, Geometry, RotatedBboxGeometry, Keypoint, KeypointSchema } from "@/types";
import { ContextMenu } from "@/components/ui/ContextMenu";
import type { PendingDrawing, Tool } from "../state/useWorkbenchState";
import type { AiBox } from "../state/transforms";
import { useElementSize, type Viewport } from "../state/useViewportTransform";
import { classColorForCanvas, hexToRgb } from "./colors";
import { stepFillOpacity } from "../shell/workbenchDisplayControls.helpers";
import { SelectionOverlay } from "./SelectionOverlay";
import { TOOL_REGISTRY, type PolygonDraftHandle, type KeypointDraftHandle } from "./tools";
import { usePolygonAutoPoints } from "./usePolygonAutoPoints";
import { POLYGON_AUTO_POINT_LIMIT } from "./polygonAutoPoints";
import { usePolygonBoundaryTrace } from "./usePolygonBoundaryTrace";
import { PolygonBoundaryTraceControls } from "./PolygonBoundaryTraceControls";
import { usePolygonSlice } from "./usePolygonSlice";
import { PolygonSliceControls } from "./PolygonSliceControls";
import { ScientificRasterControls } from "./image/ScientificRasterControls";
import { pickBoundary } from "./shared/geometry/polygonBoundaryTrace";
import { polygonSliceUnavailableReason } from "./shared/geometry/polygonSlice";
import { CanvasDrawingLayer } from "./CanvasDrawingLayer";
import { MaskOverlayLayer } from "./overlays/MaskOverlayLayer";
import { TiledMaskOverlayLayer } from "./overlays/TiledMaskOverlayLayer";
import { useMaskCompareViewportTiles } from "./overlays/MaskCompareTileLayer";
import {
  maskCompareCompanionVisible,
  type MaskCompareTileStore,
} from "./shared/maskCompareTileStore";
import type { UseMaskEditorReturn } from "../state/useMaskEditor";
import { MaskBuffer } from "./shared/geometry/maskBuffer";
import { MASK_BRUSH_MIN_PX, MASK_BRUSH_MAX_PX } from "../state/useMaskEditor";
import type { CommentCanvasDrawing } from "@/api/comments";
import { Icon } from "@/components/ui/Icon";
import type { Pt } from "./polygonGeom";
import { buildSnapIndex, type SnapMatch } from "./shared/geometry/snap";
import { WORKBENCH_CROSSHAIR_CURSOR, WORKBENCH_SELECT_CURSOR } from "./workbenchToolCursor";
import { BlurhashLayer } from "./BlurhashLayer";
import {
  imageBoxFromDrag,
  type BboxCreationMode,
  isNormalizedImagePoint,
  normalizeImageCoordinate,
  resolveSnapMatch,
  shouldRenderImageAnnotationShape,
  siblingHighlightChildren,
} from "./ImageStage.helpers";
import { resolveAnnotationVisual } from "./annotationVisual";
import type { TrackWorkbenchOpenRequest } from "../shell/TrackWorkbenchPanel";
import {
  buildImageContextMenuItems,
  findContextMenuAnnotationId,
  shouldSuppressImageContextMenu,
  type ImageContextMenuClipboardActions,
} from "./imageStageContextMenu";
import { wheelZoomFactor } from "./imageStageSettings";
import { zoomAtPoint } from "./shared/viewport/zoom";
import { IssueLayer } from "./image/IssueLayer";
import { ImageStageCommentBadges } from "./ImageStageCommentBadges";
import { useWorkbenchConfig } from "../state/useWorkbenchConfig";
import { useWorkbenchPerf } from "./shared/useWorkbenchPerf";
import { useCanvasContextMenuTarget } from "./useCanvasContextMenuTarget";
import { pickTopRasterMaskAt, type RasterMaskRenderRecord } from "./shared/rasterMaskRender";
import type { RasterMaskRecordStatus } from "./shared/useRasterMaskRecords";
import { KonvaImageTileLayer } from "./KonvaImageTileLayer";
import {
  needsPixelEnhancementPass,
  type MediaEnhanceFullParams,
} from "./shared/mediaImageEnhancer";
import { LazyMediaGpuUnderlay } from "../engine-gpu/LazyMediaGpuUnderlay";
import type {
  MediaGpuCamera3DProjectionInput,
  MediaGpuMaskSceneInput,
  MediaGpuVectorSceneInput,
} from "../engine-gpu/MediaGpuUnderlay";
import {
  useUnifiedWebGpuExperiment,
  type GpuCommittedLabelBadge,
  type GpuStagePickController,
} from "../engine-gpu/unifiedGpuExperiment";
import { useObjectColorMode } from "../state/objectColorModeStore";
import {
  isImageBitmapInstance,
  type GpuMediaImageSource,
  type WorkbenchGpuDomain,
} from "../engine-gpu/schemas";
import type { WorkbenchImageSource } from "./imagePyramid";
import { useImageStageFit } from "./useImageStageFit";
import type { RasterResourceCoordinator } from "./shared/rasterResourceCoordinator";
import { ImageStageAnnotationsLayer } from "./image/ImageStageAnnotationsLayer";
import { PluginHeatmapOverlay } from "./PluginHeatmapOverlay";
import { ImageStageOverlayLayer, SamRefineButton } from "./image/ImageStageOverlayLayer";
import { useImageGpuAnnotationBackend } from "./image/useImageGpuAnnotationBackend";
import { useImageGpuHover } from "./image/useImageGpuHover";
import { useImageStageOverviewSource } from "./image/useImageStageOverviewSource";
import { useImageStagePointerDrag } from "./image/useImageStagePointerDrag";
import type { Geom, SamCandidateShape } from "./image/imageStageTypes";
import type { SparseMaskRenderableTile } from "./shared/sparseMaskTileStore";
import styles from "./ImageStage.module.css";

interface ImageStageProps {
  resourceCoordinator?: RasterResourceCoordinator;
  gpuDomain?: WorkbenchGpuDomain;
  camera3dProjectionInput?: MediaGpuCamera3DProjectionInput | null;
  onCamera3DProjectionBackendChange?: (status: "initializing" | "active" | "fallback") => void;
  maskCompareStore?: MaskCompareTileStore | null;
  rasterMaskRecords?: readonly RasterMaskRenderRecord<"annotation">[];
  predictionRasterMaskRecords?: readonly RasterMaskRenderRecord<"prediction">[];
  tiledMaskOverviewRecord?: RasterMaskRenderRecord<"annotation"> | null;
  rasterMaskStatusById?: ReadonlyMap<string, RasterMaskRecordStatus>;
  onRetryRasterMask?: (id: string) => void;
  maskReadOnly?: boolean;
  fileUrl: string | null;
  imageSource?: WorkbenchImageSource | null;
  onImageLoadedIdentityChange?: (identity: string | null) => void;
  onRetryImagePyramid?: () => Promise<void>;
  mediaKey?: string | null;
  blurhash?: string | null;
  imageWidth?: number | null;
  imageHeight?: number | null;
  tool: Tool;
  bboxCreationMode?: BboxCreationMode;
  activeClass: string;
  selectedId: string | null;
  selectedIds?: string[];
  userBoxes: Annotation[];
  neighborGhostBoxes?: readonly Annotation[];
  aiBoxes: AiBox[];
  spacePan: boolean;
  onSpacePanDragStart?: () => void;
  vp: Viewport;
  setVp: React.Dispatch<React.SetStateAction<Viewport>>;
  fitTick: number;
  readOnly?: boolean;
  continuousCreation?: boolean;
  fadedAiIds?: Set<string>;
  pendingDrawing?: PendingDrawing;
  nudgeMap?: Map<string, Geom>;
  pendingGeomMap?: Map<string, Geometry>;
  onJoinSelected?: () => void;
  onCropSelected?: (baseId: string) => void;
  onCommitPolygonSlice?: CommitPolygonSlice;
  onSelectBox: (id: string | null, opts?: { shift?: boolean }) => void;
  onAcceptPrediction?: (b: AiBox) => void;
  onRejectPrediction?: (b: AiBox) => void;
  onDeleteUserBox?: (id: string) => void;
  onChangeUserBoxClass?: (id: string) => void;
  onPatchShapeFlag?: (
    id: string,
    flag: "z_order" | "is_locked" | "is_hidden",
    value: number | boolean,
  ) => void;
  clipboardActions?: ImageContextMenuClipboardActions | null;
  secondaryBarHidden?: boolean;
  onToggleSecondaryBar?: () => void;
  canCrossFramePropagate?: boolean;
  onCrossFramePropagate?: (direction: "next" | "prev") => void;
  onOpenTrackWorkbench?: (request?: TrackWorkbenchOpenRequest) => void;
  onCommitDrawing?: (geo: Geom) => void;
  onCommitRotatedBbox?: (geo: Geom) => void;
  onCommitRotateBbox?: (
    id: string,
    before: RotatedBboxGeometry,
    after: RotatedBboxGeometry,
  ) => void;
  onSamPrompt?: (
    prompt:
      | { kind: "point"; pt: [number, number]; alt: boolean }
      | { kind: "bbox"; bbox: [number, number, number, number] }
      | {
          kind: "scribble";
          points: [number, number][];
          alt: boolean;
          width: number;
        }
      | { kind: "exemplar"; bbox: [number, number, number, number]; alt: boolean },
  ) => void;
  pluginCandidates?: readonly ProposalCandidateItemV1[];
  pluginHeatmaps?: readonly ActivePluginHeatmap[];
  samCandidates?: SamCandidateShape[];
  samMaskRecords?: readonly RasterMaskRenderRecord<"interactive">[];
  onSelectSamMaskCandidate?: (candidateId: string) => void;
  samActiveIdx?: number;
  samSessionPoints?: { pt: [number, number]; polarity: 1 | 0 }[];
  samSessionScribbles?: {
    points: [number, number][];
    polarity: 1 | 0;
    width: number;
  }[];
  samSessionExemplars?: { bbox: [number, number, number, number]; polarity: 1 | 0 }[];
  onCommitMove?: (
    id: string,
    before: Geom,
    after: Geom,
    childMoves?: { id: string; before: Geometry; after: Geometry }[],
  ) => void;
  onCommitResize?: (id: string, before: Geom, after: Geom) => void;
  onCommitPolygonGeometry?: (id: string, before: Pt[], after: Pt[]) => void;
  onCursorMove: (pt: { x: number; y: number } | null) => void;
  onStageGeometry?: (g: { imgW: number; imgH: number; vpSize: { w: number; h: number } }) => void;
  overlay?: React.ReactNode;
  underlayLayers?: React.ReactNode;
  onSelectUnderlay?: (imageX: number, imageY: number) => boolean;
  overlayLayers?: React.ReactNode;
  mediaEnhance: MediaEnhanceFullParams;
  showHeatmaps?: boolean;
  polygonDraft?: PolygonDraftHandle;
  keypointDraft?: KeypointDraftHandle;
  keypointSchema?: KeypointSchema | null;
  onCommitKeypointGeometry?: (id: string, before: Keypoint[], after: Keypoint[]) => void;
  samSubTool?: "point" | "bbox" | "scribble" | "text" | "exemplar" | null;
  samPolarity?: "positive" | "negative";
  canvasShapes?: NonNullable<CommentCanvasDrawing["shapes"]>;
  canvasEditable?: boolean;
  canvasStroke?: string;
  onCanvasStrokeCommit?: (points: number[], stroke: string) => void;
  historicalShapes?: NonNullable<CommentCanvasDrawing["shapes"]>;
  maskEditor?: UseMaskEditorReturn;
  onRefineSamCandidate?: (idx: number) => void;
  projectRenderingConfig?: import("@/api/projects").ProjectRenderingConfig | null;
  issuePixelFeedbacks?: import("@/api/feedbacks").AnnotationFeedback[];
  highlightIssueId?: string | null;
  onIssuePinClick?: (id: string) => void;
  issuePinDropArmed?: boolean;
  onIssuePinDrop?: (x: number, y: number) => void;
  annotationCommentCounts?: Record<string, number>;
  onOpenAnnotationComments?: (annotationId: string) => void;
}

const MASK_OPERATION_PREVIEW_COLOR = [245, 158, 11] as const;
const MASK_INSTANCE_PREVIEW_COLOR = [14, 165, 233] as const;
const EMPTY_GPU_LABELS: readonly GpuCommittedLabelBadge[] = [];
const EMPTY_RASTER_MASK_RECORDS: readonly RasterMaskRenderRecord<"annotation">[] = [];
const EMPTY_PREDICTION_MASK_RECORDS: readonly RasterMaskRenderRecord<"prediction">[] = [];
const EMPTY_SAM_MASK_RECORDS: readonly RasterMaskRenderRecord<"interactive">[] = [];
const EMPTY_RASTER_MASK_STATUS_BY_ID: ReadonlyMap<string, RasterMaskRecordStatus> = new Map();
const EMPTY_TILED_EDITOR_TILES: readonly SparseMaskRenderableTile[] = [];
const EMPTY_AI_BOXES: AiBox[] = [];
const EMPTY_SELECTION: ReadonlySet<string> = new Set();

function ImageCanvasStage({
  hasSource,
  ...props
}: ComponentProps<typeof Stage> & { hasSource: boolean }) {
  const [started, setStarted] = useState(false);
  const ready = hasSource && !!props.width && !!props.height;
  useEffect(() => {
    if (ready) setStarted(true);
  }, [ready]);
  return started || ready ? <Stage {...props} /> : null;
}

export function ImageStage({
  resourceCoordinator,
  gpuDomain = "2d-media",
  camera3dProjectionInput = null,
  onCamera3DProjectionBackendChange,
  maskCompareStore,
  rasterMaskRecords = EMPTY_RASTER_MASK_RECORDS,
  predictionRasterMaskRecords = EMPTY_PREDICTION_MASK_RECORDS,
  rasterMaskStatusById = EMPTY_RASTER_MASK_STATUS_BY_ID,
  onRetryRasterMask,
  maskReadOnly = false,
  tiledMaskOverviewRecord,
  fileUrl,
  imageSource,
  onImageLoadedIdentityChange,
  onRetryImagePyramid,
  mediaKey,
  blurhash,
  imageWidth,
  imageHeight,
  tool,
  bboxCreationMode = "corner",
  activeClass,
  selectedId,
  selectedIds,
  userBoxes,
  neighborGhostBoxes,
  aiBoxes,
  spacePan,
  onSpacePanDragStart,
  vp,
  setVp,
  fitTick,
  readOnly = false,
  continuousCreation = false,
  fadedAiIds,
  pendingDrawing,
  nudgeMap,
  pendingGeomMap,
  onJoinSelected,
  onCropSelected,
  onCommitPolygonSlice,
  onSelectBox,
  onAcceptPrediction,
  onRejectPrediction,
  onDeleteUserBox,
  onChangeUserBoxClass,
  onPatchShapeFlag,
  clipboardActions,
  secondaryBarHidden,
  onToggleSecondaryBar,
  canCrossFramePropagate = false,
  onCrossFramePropagate,
  onOpenTrackWorkbench,
  onCommitDrawing,
  onCommitRotatedBbox,
  onCommitRotateBbox,
  onSamPrompt,
  pluginCandidates,
  pluginHeatmaps,
  samCandidates,
  samMaskRecords = EMPTY_SAM_MASK_RECORDS,
  onSelectSamMaskCandidate,
  samActiveIdx = 0,
  samSessionPoints,
  samSessionScribbles,
  samSessionExemplars,
  onCommitMove,
  onCommitResize,
  onCommitPolygonGeometry,
  onCursorMove,
  onStageGeometry,
  overlay,
  underlayLayers,
  onSelectUnderlay,
  overlayLayers,
  mediaEnhance: mediaEnhanceParams,
  showHeatmaps = true,
  polygonDraft,
  keypointDraft,
  keypointSchema,
  onCommitKeypointGeometry,
  samSubTool,
  samPolarity,
  canvasShapes,
  canvasEditable = false,
  canvasStroke = "#ef4444",
  onCanvasStrokeCommit,
  historicalShapes,
  maskEditor,
  onRefineSamCandidate,
  projectRenderingConfig,
  issuePixelFeedbacks,
  highlightIssueId,
  onIssuePinClick,
  issuePinDropArmed,
  onIssuePinDrop,
  annotationCommentCounts,
  onOpenAnnotationComments,
}: ImageStageProps) {
  const selSet = useMemo(
    () =>
      selectedIds?.length
        ? new Set(selectedIds)
        : selectedId
          ? new Set([selectedId])
          : EMPTY_SELECTION,
    [selectedIds, selectedId],
  );
  const selectionSize = selSet.size;
  const canonicalAiBoxes = aiBoxes.length === 0 ? EMPTY_AI_BOXES : aiBoxes;
  const userBoxById = useMemo(() => {
    const byId = new Map<string, Annotation>();
    for (const box of userBoxes) byId.set(box.id, box);
    return byId;
  }, [userBoxes]);
  const aiBoxById = useMemo(() => {
    const byId = new Map<string, AiBox>();
    for (const box of canonicalAiBoxes) byId.set(box.id, box);
    return byId;
  }, [canonicalAiBoxes]);
  const selectActive = tool === "select";
  const canEditSavedGeometry = !readOnly && !continuousCreation;
  const primarySelectedBox =
    selectedId != null && selectionSize === 1 ? userBoxById.get(selectedId) : undefined;
  const hasEditablePrimarySelection = !!primarySelectedBox && !primarySelectedBox.is_locked;
  const userLayerListening =
    (selectActive || (!continuousCreation && hasEditablePrimarySelection)) && !readOnly;
  const { config: workbenchConfig, setFields: onWorkbenchConfigChange } =
    useWorkbenchConfig(projectRenderingConfig);
  useWorkbenchPerf(workbenchConfig.common.longTaskSampleRate);
  const annotationVisual = useMemo(
    () => resolveAnnotationVisual(workbenchConfig.common),
    [workbenchConfig.common],
  );
  const maskEditorColor = useMemo(
    () => hexToRgb(classColorForCanvas(primarySelectedBox?.cls || activeClass || "mask")),
    [activeClass, primarySelectedBox?.cls],
  );
  const containerRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<Konva.Stage>(null);
  const bgLayerRef = useRef<Konva.Layer>(null);
  const unifiedGpuEnabled = useUnifiedWebGpuExperiment();
  const objectColorState = useObjectColorMode();
  const [gpuUnderlayPresenting, setGpuUnderlayPresenting] = useState(false);
  const [gpuPickController, setGpuPickController] = useState<GpuStagePickController | null>(null);
  const vpRef = useRef(vp);
  vpRef.current = vp;
  const userBoxesRef = useRef(userBoxes);
  userBoxesRef.current = userBoxes;
  const { ref: setContainerNode, size: vpSize } = useElementSize(containerRef);

  const {
    resolvedImageSource,
    imageIdentity,
    previewSourceUrl,
    rasterFrame,
    rasterPreview,
    rasterRenderIdentity,
    rasterControls,
    pyramidNeedsRecovery,
    pyramidRetryState,
    retryImagePyramid,
    imageStatus,
    displayImage,
    imgW,
    imgH,
    imageScaleRange,
    imageLoaded,
    dimsReady,
    imageTiles,
  } = useImageStageOverviewSource({
    fileUrl,
    imageSource,
    onRetryImagePyramid,
    mediaKey,
    blurhash,
    imageWidth,
    imageHeight,
    vp,
    vpSize,
    resourceCoordinator,
  });
  const rawGpuBaseImage = rasterPreview ?? displayImage ?? null;
  const workerTransferableBaseEligible = unifiedGpuEnabled && gpuDomain === "2d-media";
  const [transferableBaseState, setTransferableBaseState] = useState<{
    source: GpuMediaImageSource;
    bitmap: ImageBitmap;
  } | null>(null);
  useEffect(() => {
    if (
      !workerTransferableBaseEligible ||
      !rawGpuBaseImage ||
      isImageBitmapInstance(rawGpuBaseImage) ||
      typeof createImageBitmap !== "function"
    ) {
      setTransferableBaseState((prev) => {
        prev?.bitmap.close();
        return null;
      });
      return;
    }
    const width =
      typeof HTMLImageElement !== "undefined" && rawGpuBaseImage instanceof HTMLImageElement
        ? rawGpuBaseImage.naturalWidth
        : rawGpuBaseImage.width;
    const height =
      typeof HTMLImageElement !== "undefined" && rawGpuBaseImage instanceof HTMLImageElement
        ? rawGpuBaseImage.naturalHeight
        : rawGpuBaseImage.height;
    if (width <= 0 || height <= 0) {
      return;
    }
    let cancelled = false;
    let createdBitmap: ImageBitmap | null = null;
    void createImageBitmap(rawGpuBaseImage)
      .then((bitmap) => {
        if (cancelled) {
          bitmap.close();
          return;
        }
        createdBitmap = bitmap;
        setTransferableBaseState((prev) => {
          if (prev && prev.bitmap !== bitmap) prev.bitmap.close();
          return { source: rawGpuBaseImage, bitmap };
        });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      if (createdBitmap) {
        createdBitmap.close();
        createdBitmap = null;
      }
    };
  }, [rawGpuBaseImage, workerTransferableBaseEligible]);
  const gpuUnderlayBaseImage: GpuMediaImageSource | null =
    workerTransferableBaseEligible &&
    rawGpuBaseImage !== null &&
    transferableBaseState?.source === rawGpuBaseImage
      ? transferableBaseState.bitmap
      : rawGpuBaseImage;
  useEffect(() => {
    onImageLoadedIdentityChange?.(imageLoaded && imageIdentity ? imageIdentity : null);
  }, [imageIdentity, imageLoaded, onImageLoadedIdentityChange]);
  const maskCursorNodeRef = useRef<Konva.Circle>(null);
  const maskCursorVisibleRef = useRef(false);
  const [maskCursorVisible, setMaskCursorVisible] = useState(false);
  const updateMaskCursor = useCallback(
    (point: { x: number; y: number } | null) => {
      const visible = isNormalizedImagePoint(point);
      const node = maskCursorNodeRef.current;
      if (node) {
        if (visible) node.position({ x: point.x * imgW, y: point.y * imgH });
        node.visible(visible);
        node.getLayer()?.batchDraw();
      }
      if (maskCursorVisibleRef.current !== visible) {
        maskCursorVisibleRef.current = visible;
        setMaskCursorVisible(visible);
      }
    },
    [imgH, imgW],
  );

  const visibleSortedUserBoxes = useMemo(
    () =>
      userBoxes.filter((box) => !box.is_hidden).sort((a, b) => (a.z_order ?? 0) - (b.z_order ?? 0)),
    [userBoxes],
  );
  const displayedRasterMaskRecords = useMemo(
    () =>
      rasterMaskRecords.filter((record) => {
        const box = userBoxById.get(record.id);
        return (
          box &&
          !box.is_hidden &&
          (!maskCompareStore?.display ||
            maskCompareCompanionVisible(maskCompareStore.display, {
              source: "annotation",
              id: record.id,
            }))
        );
      }),
    [maskCompareStore, rasterMaskRecords, userBoxById],
  );
  const displayedSamMaskRecords = maskCompareCompanionVisible(maskCompareStore?.display, {
    source: "ai",
  })
    ? samMaskRecords
    : EMPTY_SAM_MASK_RECORDS;
  const displayedPredictionMaskRecords = useMemo(() => {
    if (!maskCompareCompanionVisible(maskCompareStore?.display, { source: "ai" })) {
      return EMPTY_PREDICTION_MASK_RECORDS;
    }
    return predictionRasterMaskRecords.filter((record) => aiBoxById.has(record.id));
  }, [aiBoxById, maskCompareStore, predictionRasterMaskRecords]);
  const maskCompareActive = !!maskCompareStore?.display;
  const rasterMaskIssues = useMemo(
    () =>
      [...rasterMaskStatusById.entries()].flatMap(([id, status]) =>
        status.state === "error" || status.state === "deferred" ? [{ id, status }] : [],
      ),
    [rasterMaskStatusById],
  );
  const snapIndex = useMemo(() => {
    const polygonAnnotations = visibleSortedUserBoxes.filter(
      (annotation): annotation is Annotation & { geometry: Geometry } =>
        !!annotation.geometry &&
        (annotation.geometry.type === "polygon" || annotation.geometry.type === "multi_polygon"),
    );
    return buildSnapIndex(polygonAnnotations);
  }, [visibleSortedUserBoxes]);
  const siblingHighlightChildBoxes = useMemo(
    () =>
      siblingHighlightChildren(visibleSortedUserBoxes, selectedId, selectionSize).filter(
        shouldRenderImageAnnotationShape,
      ),
    [visibleSortedUserBoxes, selectionSize, selectedId],
  );

  const viewportBBox = useMemo(() => {
    if (!imgW || !imgH || vp.scale <= 0 || !vpSize.w || !vpSize.h) return undefined;
    const bufferPx = 8;
    const sxW = vp.scale * imgW;
    const sxH = vp.scale * imgH;
    return {
      minX: Math.max(0, (-vp.tx - bufferPx) / sxW),
      minY: Math.max(0, (-vp.ty - bufferPx) / sxH),
      maxX: Math.min(1, (vpSize.w - vp.tx + bufferPx) / sxW),
      maxY: Math.min(1, (vpSize.h - vp.ty + bufferPx) / sxH),
    };
  }, [imgW, imgH, vp.scale, vp.tx, vp.ty, vpSize.w, vpSize.h]);
  const setMaskViewport = maskEditor?.setViewport;
  const maskEditorBackend = maskEditor?.backend;
  useEffect(() => {
    if (!setMaskViewport || maskEditorBackend !== "tiled" || !viewportBBox || !imgW || !imgH) {
      setMaskViewport?.(null);
      return;
    }
    setMaskViewport({
      x: viewportBBox.minX * imgW,
      y: viewportBBox.minY * imgH,
      width: (viewportBBox.maxX - viewportBBox.minX) * imgW,
      height: (viewportBBox.maxY - viewportBBox.minY) * imgH,
    });
  }, [imgH, imgW, maskEditorBackend, setMaskViewport, viewportBBox]);

  useEffect(() => {
    onStageGeometry?.({ imgW, imgH, vpSize });
  }, [imgW, imgH, vpSize, onStageGeometry]);

  const contextMenu = useCanvasContextMenuTarget<string | null>(null);
  const rightDownRef = useRef<{ x: number; y: number } | null>(null);
  const [polygonCursor, setPolygonCursor] = useState<{ x: number; y: number } | null>(null);
  const [snapIndicator, setSnapIndicator] = useState<{ x: number; y: number } | null>(null);
  const { close: closeContextMenu, openFor: openContextMenu } = contextMenu;
  useEffect(() => {
    setPolygonCursor(null);
    setSnapIndicator(null);
    rightDownRef.current = null;
    closeContextMenu();
  }, [closeContextMenu, imageIdentity]);

  const toImg = useCallback(
    (clientX: number, clientY: number): { x: number; y: number } | null => {
      const rect = containerRef.current?.getBoundingClientRect();
      if (!rect || !imgW || !imgH) return null;
      return normalizeImageCoordinate(clientX, clientY, rect, vpRef.current, imgW, imgH);
    },
    [imgW, imgH],
  );

  const findSnapMatch = useCallback(
    (
      pt: { x: number; y: number },
      evt: Pick<MouseEvent | PointerEvent, "altKey">,
      excludeAnnotationId?: string,
    ): SnapMatch | null => {
      if (evt.altKey || !imgW || !imgH) return null;
      const transform = { imgW, imgH, scale: vpRef.current.scale };
      const point: Pt = [pt.x, pt.y];
      const points = excludeAnnotationId
        ? snapIndex.points.filter((candidate) => candidate.annotationId !== excludeAnnotationId)
        : snapIndex.points;
      const segments = excludeAnnotationId
        ? snapIndex.segments.filter((candidate) => candidate.annotationId !== excludeAnnotationId)
        : snapIndex.segments;
      return resolveSnapMatch(
        point,
        { points, segments },
        workbenchConfig.image.snapThresholdPx,
        transform,
      );
    },
    [imgW, imgH, snapIndex, workbenchConfig.image.snapThresholdPx],
  );

  const snapImagePoint = useCallback(
    (
      pt: { x: number; y: number },
      evt: Pick<MouseEvent | PointerEvent, "altKey">,
      excludeAnnotationId?: string,
    ) => {
      const match = findSnapMatch(pt, evt, excludeAnnotationId);
      if (!match) return { point: pt, match: null };
      return { point: { x: match.point[0], y: match.point[1] }, match };
    },
    [findSnapMatch],
  );

  const { fitted, fitNow } = useImageStageFit({
    imageIdentity,
    imageWidth: imgW,
    imageHeight: imgH,
    dimsReady,
    viewportSize: vpSize,
    setViewport: setVp,
    fitTick,
    autoFitOnResize: workbenchConfig.image.autoFitOnResize,
  });
  const imageReady = imageStatus === "loaded" && imageLoaded && fitted;
  const sliceEnabled =
    tool === "select" && imageReady && !readOnly && !pendingDrawing && !maskReadOnly;
  const polygonSlice = usePolygonSlice({
    enabled: sliceEnabled,
    owner: imageIdentity,
    annotations: userBoxes,
    commit: onCommitPolygonSlice,
  });
  const polygonSliceActive = Boolean(polygonSlice.session);
  useLayoutEffect(() => {
    stageRef.current?.getLayers().forEach((layer) => layer.drawHit());
  }, [polygonSliceActive]);
  const boundaryTrace = usePolygonBoundaryTrace({
    enabled: tool === "polygon" && imageReady && !readOnly && !pendingDrawing,
    owner: imageIdentity,
    annotations: userBoxes,
    width: imgW * vp.scale,
    height: imgH * vp.scale,
    draft: polygonDraft,
  });
  const startPolygonAutoPoints = usePolygonAutoPoints({
    enabled:
      tool === "polygon" &&
      imageReady &&
      !readOnly &&
      !pendingDrawing &&
      !spacePan &&
      !boundaryTrace.trace,
    owner: imageIdentity,
    view: `${vp.scale}:${vp.tx}:${vp.ty}`,
    width: imgW * vp.scale,
    height: imgH * vp.scale,
    draft: polygonDraft,
    toImage: toImg,
    snap: snapImagePoint,
  });

  useLayoutEffect(() => {
    if (fitted) stageRef.current?.draw();
  }, [fitted]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (e.shiftKey && !(e.ctrlKey || e.metaKey) && !e.altKey) {
        const delta = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
        if (delta !== 0) {
          e.preventDefault();
          const nextOpacity = stepFillOpacity(workbenchConfig.common.fillOpacity, delta);
          if (nextOpacity !== workbenchConfig.common.fillOpacity) {
            onWorkbenchConfigChange({ common: { fillOpacity: nextOpacity } });
          }
          return;
        }
      }
      const imagePoint = toImg(e.clientX, e.clientY);
      if (
        !maskCompareActive &&
        !(e.ctrlKey || e.metaKey) &&
        tool === "mask" &&
        maskEditor &&
        isNormalizedImagePoint(imagePoint) &&
        Math.abs(e.deltaY) > Math.abs(e.deltaX)
      ) {
        e.preventDefault();
        const delta = e.deltaY < 0 ? 2 : -2;
        const next = Math.max(
          MASK_BRUSH_MIN_PX,
          Math.min(MASK_BRUSH_MAX_PX, maskEditor.radius + delta),
        );
        maskEditor.setRadius(next);
        return;
      }
      if (!(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const cx = e.clientX - rect.left;
      const cy = e.clientY - rect.top;
      const factor = wheelZoomFactor(e.deltaY, workbenchConfig.image.zoomStepFactor);
      const cur = vpRef.current;
      setVp(zoomAtPoint(cur, cx, cy, cur.scale * factor, imageScaleRange));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [
    imageScaleRange,
    maskCompareActive,
    onWorkbenchConfigChange,
    setVp,
    maskEditor,
    toImg,
    tool,
    workbenchConfig.common.fillOpacity,
    workbenchConfig.image.zoomStepFactor,
  ]);

  const { drag, setDrag } = useImageStagePointerDrag({
    imageIdentity,
    readOnly,
    tool,
    imgW,
    imgH,
    setVp,
    userBoxes,
    userBoxesRef,
    primarySelectedBox,
    maskEditor,
    maskCompareActive,
    canvasStroke,
    toImg,
    snapImagePoint,
    setSnapIndicator,
    updateMaskCursor,
    onCommitDrawing,
    onCommitRotatedBbox,
    onCommitRotateBbox,
    onSamPrompt,
    onCommitMove,
    onCommitResize,
    onCommitPolygonGeometry,
    onCommitKeypointGeometry,
    onCanvasStrokeCommit,
  });

  const gpuAnnotationsEnabled =
    unifiedGpuEnabled && Boolean(resolvedImageSource) && !pluginHeatmaps?.length;
  const {
    backend: gpuAnnotationBackend,
    reportBackend: reportGpuAnnotationBackend,
    promotedIds: gpuActiveOverlayIds,
    konvaAnnotationIds,
  } = useImageGpuAnnotationBackend({
    enabled: gpuAnnotationsEnabled,
    selectedId,
    selectedIds: selSet,
    draggedId: drag && "id" in drag ? drag.id : undefined,
    sliceSourceId: polygonSlice.session?.source.id,
    nudges: nudgeMap,
    pending: pendingGeomMap,
  });
  const gpuVectorActive = gpuAnnotationBackend === "active" && gpuPickController !== null;

  const { hoveredGpuId, probeHover, clearHover } = useImageGpuHover(
    gpuVectorActive &&
      fitted &&
      selectActive &&
      !spacePan &&
      !drag &&
      !polygonSlice.session &&
      !boundaryTrace.trace
      ? gpuPickController
      : null,
    containerRef,
    imageIdentity,
    vp,
    vpSize,
  );

  const customMaskCursorActive =
    tool === "mask" &&
    !maskCompareActive &&
    !!maskEditor &&
    (maskEditor.tool === "brush" || maskEditor.tool === "erase");

  useEffect(() => {
    if (!customMaskCursorActive) updateMaskCursor(null);
  }, [customMaskCursorActive, updateMaskCursor]);

  const polygonClickPair = useRef<{ previousPlain: Pt | null; allowDoubleClick: boolean }>({
    previousPlain: null,
    allowDoubleClick: false,
  });
  useEffect(() => {
    polygonClickPair.current = { previousPlain: null, allowDoubleClick: false };
  }, [tool, imageIdentity]);
  const handleStageMouseDown = (e: Konva.KonvaEventObject<MouseEvent>) => {
    if (e.target !== (stageRef.current as unknown)) {
      return;
    }
    const pt =
      tool === "mask" && maskEditor?.tool === "slice_mask"
        ? toImg(Math.floor(e.evt.clientX), Math.floor(e.evt.clientY))
        : toImg(e.evt.clientX, e.evt.clientY);
    if (!pt) return;
    if (polygonSlice.session && !spacePan && e.evt.button === 0) {
      containerRef.current?.focus({ preventScroll: true });
      const hit = !e.evt.altKey
        ? pickBoundary(
            polygonSlice.session.source.geometry.points,
            [pt.x, pt.y],
            imgW * vp.scale,
            imgH * vp.scale,
          )
        : null;
      polygonSlice.addPoint(hit?.point ?? [pt.x, pt.y]);
      return;
    }
    if (boundaryTrace.trace && !spacePan && e.evt.button === 0) {
      polygonClickPair.current = { previousPlain: null, allowDoubleClick: false };
      boundaryTrace.pick([pt.x, pt.y]);
      return;
    }
    if (tool === "polygon") {
      const plain = !e.evt.shiftKey && !spacePan && e.evt.button === 0;
      const previous = polygonClickPair.current.previousPlain;
      polygonClickPair.current = {
        previousPlain: plain ? [e.evt.clientX, e.evt.clientY] : null,
        allowDoubleClick:
          plain &&
          !!previous &&
          Math.hypot(previous[0] - e.evt.clientX, previous[1] - e.evt.clientY) <= 4,
      };
    }
    if (tool === "mask" && !spacePan && !isNormalizedImagePoint(pt)) return;
    if ((e.evt.ctrlKey || e.evt.metaKey) && samMaskRecords.length > 0) {
      const candidate = pickTopRasterMaskAt(samMaskRecords, pt);
      if (candidate) {
        onSelectSamMaskCandidate?.(candidate.id);
        return;
      }
    }
    if (tool === "select" && !spacePan) {
      if (gpuVectorActive && gpuPickController && e.evt.button === 0) {
        const rect = containerRef.current?.getBoundingClientRect();
        const gpuHitId = rect
          ? gpuPickController.pickImmediateAtClient(e.evt.clientX, e.evt.clientY, rect)
          : null;
        if (gpuHitId) {
          onSelectBox(gpuHitId, { shift: e.evt.shiftKey });
          return;
        }
      }
      const hit =
        pickTopRasterMaskAt(displayedRasterMaskRecords, pt) ??
        pickTopRasterMaskAt(displayedPredictionMaskRecords, pt);
      if (hit) {
        onSelectBox(hit.id, { shift: e.evt.shiftKey });
        return;
      }
      if (
        e.evt.button === 0 &&
        !pendingDrawing &&
        isNormalizedImagePoint(pt) &&
        onSelectUnderlay?.(pt.x * imgW, pt.y * imgH)
      ) {
        return;
      }
    }
    const effective = spacePan ? TOOL_REGISTRY.hand : TOOL_REGISTRY[tool];
    if (spacePan && e.evt.button === 0) onSpacePanDragStart?.();
    const init = effective.onPointerDown?.({
      pt,
      evt: e.evt,
      vp,
      activeClass,
      imgW,
      imgH,
      spacePan,
      readOnly: readOnly || (tool === "mask" && (maskReadOnly || maskCompareActive)),
      pendingDrawing: !!pendingDrawing,
      bboxCreationMode,
      onClearSelection: () => onSelectBox(null),
      preserveSelectionForPrompt:
        primarySelectedBox?.geometry?.type === "raster_mask" &&
        (tool === "smart-point" || tool === "smart-box" || tool === "smart-scribble"),
      snapPoint: (candidate, evt) => {
        const snapped = snapImagePoint(candidate, evt);
        setSnapIndicator(snapped.match ? snapped.point : null);
        return snapped.point;
      },
      polygonDraft,
      startPolygonAutoPoints,
      keypointDraft,
      samPolarity,
      maskEditor,
      annotationLocked: !!primarySelectedBox?.is_locked || maskReadOnly,
    });
    if (init) setDrag(init);
  };

  const handleStageDblClick = () => {
    if (tool === "mask" && maskEditor?.tool === "slice_mask") return;
    if (polygonSlice.session) return;
    if (boundaryTrace.trace) return;
    if (tool === "polygon" && !polygonClickPair.current.allowDoubleClick) return;
    if (tool === "polygon" && polygonDraft && polygonDraft.points.length >= 3) {
      polygonDraft.close();
      return;
    }
    if (tool === "polyline" && polygonDraft && polygonDraft.points.length >= 2) {
      polygonDraft.close();
      return;
    }
    fitNow();
  };

  const handleStageMouseMove = (e: Konva.KonvaEventObject<MouseEvent>) => {
    const pt = toImg(e.evt.clientX, e.evt.clientY);
    const inImagePoint = isNormalizedImagePoint(pt) ? pt : null;
    onCursorMove(inImagePoint);
    if (
      (tool === "polygon" || tool === "polyline") &&
      polygonDraft &&
      polygonDraft.points.length > 0
    ) {
      const snapped = pt ? snapImagePoint(pt, e.evt) : { point: null, match: null };
      setPolygonCursor(snapped.point);
      setSnapIndicator(snapped.match ? snapped.point : null);
    } else if (tool === "keypoint" && keypointDraft && keypointDraft.nodeCount > 0) {
      setPolygonCursor(pt);
      setSnapIndicator(null);
    } else if (polygonCursor) {
      setPolygonCursor(null);
      setSnapIndicator(null);
    } else if (snapIndicator) {
      setSnapIndicator(null);
    }
    if (customMaskCursorActive) {
      updateMaskCursor(inImagePoint);
    } else if (maskCursorVisibleRef.current) {
      updateMaskCursor(null);
    }
    probeHover(e.evt.clientX, e.evt.clientY);
  };

  const containerCursor =
    drag?.kind === "pan"
      ? "grabbing"
      : tool === "hand" || spacePan
        ? "grab"
        : tool === "select"
          ? hoveredGpuId && !drag
            ? "pointer"
            : WORKBENCH_SELECT_CURSOR
          : tool === "canvas"
            ? WORKBENCH_CROSSHAIR_CURSOR
            : tool === "mask"
              ? customMaskCursorActive
                ? maskCursorVisible
                  ? "none"
                  : WORKBENCH_SELECT_CURSOR
                : WORKBENCH_CROSSHAIR_CURSOR
              : pendingDrawing
                ? WORKBENCH_SELECT_CURSOR
                : WORKBENCH_CROSSHAIR_CURSOR;

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    el.style.setProperty("--image-stage-cursor", containerCursor);
  }, [containerCursor]);

  useEffect(() => {
    if (resolvedImageSource?.kind === "pyramid" || gpuUnderlayPresenting) return;
    const canvasEl = bgLayerRef.current?.getCanvas?.()._canvas as HTMLCanvasElement | undefined;
    if (!canvasEl) return;
    canvasEl.style.filter = mediaEnhanceParams.rawCssFilter || "";
  }, [
    displayImage,
    gpuUnderlayPresenting,
    mediaEnhanceParams.rawCssFilter,
    resolvedImageSource?.kind,
  ]);

  const maskOperationPreviewBuffer = useMemo(() => {
    const preview = maskEditor?.operationPreview;
    if (!preview || preview.alpha.length !== imgW * imgH) return null;
    const buffer = new MaskBuffer({ width: imgW, height: imgH });
    buffer.replaceAlpha(preview.alpha);
    return buffer;
  }, [imgH, imgW, maskEditor?.operationPreview]);
  const maskInstancePreviewBuffer = useMemo(() => {
    const preview = maskEditor?.instanceOperationPreview;
    if (!preview || preview.plan.focusAlpha.length !== imgW * imgH) return null;
    const buffer = new MaskBuffer({ width: imgW, height: imgH });
    buffer.replaceAlpha(preview.plan.focusAlpha);
    return buffer;
  }, [imgH, imgW, maskEditor?.instanceOperationPreview]);

  const drawingPreview = drag?.kind === "draw" ? imageBoxFromDrag(drag) : null;

  const samPreview =
    drag?.kind === "samProbe"
      ? {
          x: Math.min(drag.sx, drag.cx),
          y: Math.min(drag.sy, drag.cy),
          w: Math.abs(drag.cx - drag.sx),
          h: Math.abs(drag.cy - drag.sy),
        }
      : null;

  const overrideGeom = (id: string): Geom | null => {
    if (drag && (drag.kind === "move" || drag.kind === "resize") && drag.id === id) return drag.cur;
    if (nudgeMap?.has(id)) return nudgeMap.get(id) ?? null;
    const pg = pendingGeomMap?.get(id);
    if (pg && pg.type === "bbox") return { x: pg.x, y: pg.y, w: pg.w, h: pg.h };
    return null;
  };

  const polyOverridePoints = (id: string): Pt[] | null => {
    if (drag && (drag.kind === "polyVertex" || drag.kind === "polyMove") && drag.id === id)
      return drag.cur;
    const pg = pendingGeomMap?.get(id);
    if (pg && (pg.type === "polygon" || pg.type === "polyline")) return pg.points;
    return null;
  };

  const kpOverridePoints = (id: string): Keypoint[] | null => {
    if (drag && drag.kind === "kpNode" && drag.id === id) return drag.cur;
    const pg = pendingGeomMap?.get(id);
    if (pg && pg.type === "keypoint") return pg.points;
    return null;
  };

  const rotatedOverride = (id: string): RotatedBboxGeometry | null => {
    const pg = pendingGeomMap?.get(id);
    if (pg && pg.type === "rotated_bbox") return pg;
    return null;
  };

  const commentedBoxes = useMemo(
    () =>
      workbenchConfig.common.showAnnotationComments && annotationCommentCounts
        ? visibleSortedUserBoxes.filter(({ id }) => {
            const count = annotationCommentCounts[id];
            return Number.isFinite(count) && Math.trunc(count) > 0;
          })
        : [],
    [
      annotationCommentCounts,
      visibleSortedUserBoxes,
      workbenchConfig.common.showAnnotationComments,
    ],
  );
  const commentBadgeAnnotations = fitted
    ? commentedBoxes.map((annotation) => {
        let geometry = annotation.geometry;
        const boxOverride = overrideGeom(annotation.id);
        if (boxOverride && (!geometry || geometry.type === "bbox")) {
          geometry = { type: "bbox", ...boxOverride };
        } else if (geometry?.type === "polygon" || geometry?.type === "polyline") {
          const points = polyOverridePoints(annotation.id);
          if (points) geometry = { ...geometry, points };
        } else if (geometry?.type === "keypoint") {
          const points = kpOverridePoints(annotation.id);
          if (points) geometry = { ...geometry, points };
        } else if (geometry?.type === "rotated_bbox") {
          let liveGeometry = rotatedOverride(annotation.id) ?? geometry;
          if (
            drag &&
            (drag.kind === "moveRotatedBox" || drag.kind === "resizeRotatedBox") &&
            drag.id === annotation.id
          ) {
            liveGeometry = drag.cur;
          } else if (drag?.kind === "rotateBox" && drag.id === annotation.id) {
            liveGeometry = { ...liveGeometry, angle: drag.cur };
          }
          geometry = liveGeometry;
        }
        return geometry === annotation.geometry ? annotation : { ...annotation, geometry };
      })
    : [];

  const handleUserShapeClick = useCallback(
    (id: string, evt?: Konva.KonvaEventObject<MouseEvent>) => {
      const shift = !!evt?.evt?.shiftKey;
      onSelectBox(id, { shift });
    },
    [onSelectBox],
  );

  const selectedBox = selectedId
    ? (userBoxById.get(selectedId) ?? aiBoxById.get(selectedId) ?? null)
    : null;
  const contextMenuTarget = contextMenu.target
    ? (userBoxById.get(contextMenu.target) ?? null)
    : null;
  const contextMenuSelectedAnnotations = useMemo(() => {
    if (!contextMenuTarget) return [];
    if (!selSet.has(contextMenuTarget.id)) return [contextMenuTarget];
    return userBoxes.filter((annotation) => selSet.has(annotation.id));
  }, [contextMenuTarget, selSet, userBoxes]);
  const keypointDraftPending =
    tool === "keypoint" &&
    Boolean(
      keypointDraft &&
      keypointDraft.nodeCount > 0 &&
      keypointDraft.points.length < keypointDraft.nodeCount,
    );
  const contextMenuItems = useMemo(() => {
    if (!contextMenuTarget) return [];
    const zOrders = userBoxes.map((annotation) => annotation.z_order ?? 0);
    const ownZ = contextMenuTarget.z_order ?? 0;
    return buildImageContextMenuItems({
      annotation: contextMenuTarget,
      readOnly,
      minZOrder: zOrders.length > 0 ? Math.min(...zOrders, ownZ) : ownZ,
      maxZOrder: zOrders.length > 0 ? Math.max(...zOrders, ownZ) : ownZ,
      clipboard: clipboardActions ?? null,
      selectedAnnotations: contextMenuSelectedAnnotations,
      onChangeClass: onChangeUserBoxClass,
      onJoinSelected,
      onCropSelected,
      onSlicePolygon: onCommitPolygonSlice
        ? (annotation) => {
            polygonSlice.begin(annotation);
            onSelectBox(null);
            requestAnimationFrame(() => containerRef.current?.focus({ preventScroll: true }));
          }
        : undefined,
      sliceDisabledReason: !sliceEnabled
        ? "请切换到选择工具并结束当前编辑"
        : polygonSliceUnavailableReason(contextMenuTarget, userBoxes),
      onDelete: onDeleteUserBox,
      onPatchFlag: onPatchShapeFlag,
      secondaryBarHidden,
      onToggleSecondaryBar,
      canCrossFramePropagate,
      onCrossFramePropagate,
      onOpenTrackWorkbench,
    });
  }, [
    canCrossFramePropagate,
    clipboardActions,
    contextMenuTarget,
    contextMenuSelectedAnnotations,
    onChangeUserBoxClass,
    onCrossFramePropagate,
    onOpenTrackWorkbench,
    onJoinSelected,
    onCropSelected,
    onCommitPolygonSlice,
    onSelectBox,
    polygonSlice,
    sliceEnabled,
    onDeleteUserBox,
    onPatchShapeFlag,
    readOnly,
    userBoxes,
    secondaryBarHidden,
    onToggleSecondaryBar,
  ]);

  const isSelectedAi = selectedBox ? "predictionId" in selectedBox : false;

  const pendingColor = classColorForCanvas(activeClass || "pending");
  const handleContextMenu = useCallback(
    (evt: ReactMouseEvent<HTMLDivElement>) => {
      evt.preventDefault();
      const down = rightDownRef.current;
      rightDownRef.current = null;
      if (
        shouldSuppressImageContextMenu({
          readOnly,
          keypointDraftPending,
          down,
          point: { x: evt.clientX, y: evt.clientY },
        })
      ) {
        closeContextMenu();
        return;
      }
      const stage = stageRef.current;
      if (!stage) {
        closeContextMenu();
        return;
      }
      const rect = stage.container().getBoundingClientRect();
      const hitNode = stage.getIntersection({
        x: evt.clientX - rect.left,
        y: evt.clientY - rect.top,
      });
      const hitId = findContextMenuAnnotationId(hitNode);
      const gpuHitId =
        gpuVectorActive && gpuPickController
          ? gpuPickController.pickImmediateAtClient(evt.clientX, evt.clientY, rect)
          : null;
      const imagePoint = toImg(evt.clientX, evt.clientY);
      const rasterHit = imagePoint
        ? pickTopRasterMaskAt(displayedRasterMaskRecords, imagePoint)
        : null;
      const targetId = hitId ?? gpuHitId ?? rasterHit?.id ?? null;
      const target = targetId ? userBoxById.get(targetId) : undefined;
      if (!target) {
        closeContextMenu();
        return;
      }
      if (!selSet.has(target.id)) onSelectBox(target.id);
      openContextMenu(evt.clientX, evt.clientY, target.id);
    },
    [
      closeContextMenu,
      openContextMenu,
      displayedRasterMaskRecords,
      gpuPickController,
      gpuVectorActive,
      keypointDraftPending,
      onSelectBox,
      readOnly,
      selSet,
      toImg,
      userBoxById,
    ],
  );

  const gpuCompareViewport = useMemo(
    () =>
      viewportBBox && imgW > 0 && imgH > 0
        ? {
            x: viewportBBox.minX * imgW,
            y: viewportBBox.minY * imgH,
            width: (viewportBBox.maxX - viewportBBox.minX) * imgW,
            height: (viewportBBox.maxY - viewportBBox.minY) * imgH,
          }
        : null,
    [imgH, imgW, viewportBBox],
  );
  const gpuCompareTiles = useMaskCompareViewportTiles(
    maskCompareStore,
    gpuCompareViewport,
    gpuVectorActive,
  );
  const gpuHandlesTiledMaskEditor =
    !maskCompareActive &&
    tool === "mask" &&
    Boolean(maskEditor?.active && maskEditor.backend === "tiled" && !tiledMaskOverviewRecord);

  const gpuVectorSceneInput = useMemo<MediaGpuVectorSceneInput | null>(() => {
    if (!gpuAnnotationsEnabled || imgW <= 0 || imgH <= 0) return null;
    return {
      imgW,
      imgH,
      visual: annotationVisual,
      fadedOpacity: workbenchConfig.image.fadedOpacity,
      objectColorState,
      keypointSchema,
      aiBoxes: canonicalAiBoxes,
      fadedAiIds,
      visibleSortedUserBoxes,
      siblingHighlightChildBoxes,
      selectedIds: selSet,
      excludedIds: gpuActiveOverlayIds,
    };
  }, [
    annotationVisual,
    canonicalAiBoxes,
    fadedAiIds,
    gpuActiveOverlayIds,
    imgH,
    imgW,
    keypointSchema,
    objectColorState,
    selSet,
    siblingHighlightChildBoxes,
    gpuAnnotationsEnabled,
    visibleSortedUserBoxes,
    workbenchConfig.image.fadedOpacity,
  ]);

  const gpuMaskSceneInput = useMemo<MediaGpuMaskSceneInput | null>(() => {
    if (!gpuAnnotationsEnabled || imgW <= 0 || imgH <= 0) return null;
    return {
      imgW,
      imgH,
      visual: annotationVisual,
      fadedOpacity: workbenchConfig.image.fadedOpacity,
      objectColorState,
      aiBoxes: canonicalAiBoxes,
      fadedAiIds,
      visibleUserBoxById: userBoxById,
      predictionMaskRecords: displayedPredictionMaskRecords,
      annotationMaskRecords: displayedRasterMaskRecords,
      tiledEditorTiles: gpuHandlesTiledMaskEditor
        ? (maskEditor?.tiledTiles ?? EMPTY_TILED_EDITOR_TILES)
        : EMPTY_TILED_EDITOR_TILES,
      tiledEditorColor: maskEditorColor,
      tiledEditorOpacity: annotationVisual.fillOpacitySelected,
      compareTiles: gpuCompareTiles,
      excludedIds: gpuActiveOverlayIds,
    };
  }, [
    annotationVisual,
    canonicalAiBoxes,
    displayedPredictionMaskRecords,
    displayedRasterMaskRecords,
    fadedAiIds,
    gpuActiveOverlayIds,
    gpuCompareTiles,
    gpuHandlesTiledMaskEditor,
    imgH,
    imgW,
    maskEditor?.tiledTiles,
    maskEditorColor,
    objectColorState,
    gpuAnnotationsEnabled,
    userBoxById,
    workbenchConfig.image.fadedOpacity,
  ]);

  const gpuCommittedLabels = useMemo(() => {
    if (!gpuVectorActive || !gpuPickController) return EMPTY_GPU_LABELS;
    return gpuPickController.getDeclutteredLabels({
      panX: vp.tx,
      panY: vp.ty,
      scale: vp.scale,
      canvasWidth: vpSize.w,
      canvasHeight: vpSize.h,
      hoveredId: hoveredGpuId,
    });
  }, [
    gpuPickController,
    gpuVectorActive,
    hoveredGpuId,
    vp.scale,
    vp.tx,
    vp.ty,
    vpSize.h,
    vpSize.w,
  ]);

  const keyboardMenuTarget =
    !readOnly && !keypointDraftPending && !polygonSlice.session && !isSelectedAi
      ? selectedBox
      : null;

  return (
    <div
      ref={setContainerNode}
      data-testid="workbench-stage"
      tabIndex={0}
      role="region"
      aria-label="图像标注画布"
      aria-haspopup={keyboardMenuTarget ? "menu" : undefined}
      onKeyDown={(event) => {
        if (!keyboardMenuTarget) return;
        contextMenu.handleKeyDown(event, keyboardMenuTarget.id);
      }}
      onKeyDownCapture={(event) => polygonSlice.keyDown(event.nativeEvent)}
      data-image-identity={imageIdentity}
      data-image-ready={imageReady ? "true" : "false"}
      data-image-decoded-width={displayImage?.naturalWidth}
      data-image-decoded-height={displayImage?.naturalHeight}
      data-image-logical-width={imageReady ? imgW : undefined}
      data-image-logical-height={imageReady ? imgH : undefined}
      data-image-tile-retrying={
        (imageTiles.snapshot?.retryingVisibleTiles ?? 0) > 0 ? "true" : "false"
      }
      data-media-x={vp.tx}
      data-media-y={vp.ty}
      data-media-width={imgW * vp.scale}
      data-media-height={imgH * vp.scale}
      data-active-class={activeClass}
      data-user-box-count={userBoxes.length}
      data-selected-box-count={selectionSize}
      data-vector-backend={gpuAnnotationBackend}
      data-ai-box-count={aiBoxes.length}
      data-sam-candidate-count={samCandidates?.length ?? 0}
      data-pending-drawing={pendingDrawing ? "true" : "false"}
      data-polygon-draft-count={polygonDraft?.points.length ?? 0}
      data-drag-kind={drag?.kind ?? "none"}
      data-drag-changed={
        drag?.kind === "draw" && (drag.cx !== drag.sx || drag.cy !== drag.sy) ? "true" : "false"
      }
      className={styles.root}
      onMouseLeave={() => {
        onCursorMove(null);
        setSnapIndicator(null);
        clearHover();
        updateMaskCursor(null);
      }}
      onContextMenu={handleContextMenu}
      onPointerDown={(evt) => {
        if (evt.button !== 2) return;
        rightDownRef.current = { x: evt.clientX, y: evt.clientY };
        closeContextMenu();
        if (drag || readOnly) return;
        if (keypointDraftPending) return;
        evt.preventDefault();
        setDrag({ kind: "pan", sx: evt.clientX, sy: evt.clientY });
      }}
    >
      <PolygonSliceControls controller={polygonSlice} />
      {rasterControls && <ScientificRasterControls {...rasterControls} />}
      {tool === "polygon" &&
        imageReady &&
        !readOnly &&
        !pendingDrawing &&
        polygonDraft?.boundaryTrace && (
          <PolygonBoundaryTraceControls
            controller={boundaryTrace}
            onBegin={() => {
              onSelectBox(null);
              setSnapIndicator(null);
              boundaryTrace.begin();
            }}
          />
        )}
      {tool === "polygon" && (polygonDraft?.points.length ?? 0) > 0 && (
        <div
          role="status"
          data-testid="polygon-auto-points-status"
          className="pointer-events-none absolute bottom-3 left-3 z-local-overlay rounded border border-border bg-card px-3 py-2 text-xs text-muted-foreground"
        >
          {(polygonDraft?.points.length ?? 0) >= POLYGON_AUTO_POINT_LIMIT
            ? "已达 20,000 点，自动落点已暂停；Backspace 撤一点，Esc 取消草稿"
            : `${polygonDraft?.points.length} 点 · Shift 拖动自动落点 · Enter 闭合 · Backspace 撤一点`}
        </div>
      )}
      {!imageLoaded && previewSourceUrl && blurhash && <BlurhashLayer hash={blurhash} />}

      {!resolvedImageSource && (
        <div className={styles.emptyState}>
          <Icon name="warning" size={32} />
          <div className={styles.emptyStateText}>图像不可用</div>
        </div>
      )}

      {(resolvedImageSource?.kind === "pyramid-pending" ||
        resolvedImageSource?.kind === "pyramid-failed") && (
        <div className={styles.pyramidStatus} role="status">
          <Icon
            name={resolvedImageSource.kind === "pyramid-pending" ? "clock" : "warning"}
            size={14}
          />
          {resolvedImageSource.width <= 0 || resolvedImageSource.height <= 0
            ? resolvedImageSource.kind === "pyramid-pending"
              ? "正在准备图片，当前显示安全预览"
              : "图片暂不可用，当前显示安全预览"
            : resolvedImageSource.kind === "pyramid-pending"
              ? "高清切片生成中，当前显示预览"
              : "高清切片暂不可用，当前显示安全预览"}
          {resolvedImageSource.kind === "pyramid-failed" && onRetryImagePyramid && (
            <button
              type="button"
              className={styles.pyramidRetryButton}
              disabled={pyramidRetryState === "pending"}
              onClick={() => void retryImagePyramid()}
            >
              {pyramidRetryState === "pending"
                ? "重试中…"
                : pyramidRetryState === "failed"
                  ? "重试失败，再试一次"
                  : "重新生成"}
            </button>
          )}
        </div>
      )}

      {pyramidNeedsRecovery && (
        <div className={styles.pyramidStatus} role="status">
          <Icon name="clock" size={14} />
          {(imageTiles.snapshot?.retryingVisibleTiles ?? 0) > 0
            ? "高清切片请求失败，正在自动重试"
            : "正在恢复图像清晰度"}
        </div>
      )}

      <div className={fitted ? styles.konvaHost : `${styles.konvaHost} ${styles.konvaHostHidden}`}>
        <LazyMediaGpuUnderlay
          enabled={
            (unifiedGpuEnabled || needsPixelEnhancementPass(mediaEnhanceParams)) &&
            Boolean(resolvedImageSource)
          }
          forceWebGl2Fallback={!unifiedGpuEnabled}
          gpuDomain={gpuDomain}
          sourceIdentity={rasterRenderIdentity}
          rasterFrame={rasterFrame}
          canvasWidth={vpSize.w}
          canvasHeight={vpSize.h}
          panX={vp.tx}
          panY={vp.ty}
          scale={vp.scale}
          baseImage={gpuUnderlayBaseImage}
          imageWidth={imgW}
          imageHeight={imgH}
          scheduler={resolvedImageSource?.kind === "pyramid" ? imageTiles.scheduler : null}
          tileRevision={imageTiles.revision}
          imageSmoothingEnabled={workbenchConfig.image.smoothImage}
          mediaEnhance={mediaEnhanceParams}
          vectorSceneInput={gpuVectorSceneInput}
          maskSceneInput={gpuMaskSceneInput}
          camera3dProjectionInput={camera3dProjectionInput}
          onPresentingChange={setGpuUnderlayPresenting}
          onPickControllerChange={setGpuPickController}
          onVectorBackendChange={reportGpuAnnotationBackend}
          onCamera3DProjectionBackendChange={onCamera3DProjectionBackendChange}
        />
        <ImageCanvasStage
          hasSource={!!resolvedImageSource}
          ref={stageRef}
          width={vpSize.w}
          height={vpSize.h}
          x={vp.tx}
          y={vp.ty}
          scaleX={vp.scale}
          scaleY={vp.scale}
          onMouseDown={handleStageMouseDown}
          onMouseMove={handleStageMouseMove}
          onDblClick={handleStageDblClick}
        >
          {resolvedImageSource?.kind === "pyramid" ? (
            <KonvaImageTileLayer
              key={imageIdentity}
              overviewImage={rasterPreview ?? displayImage}
              imageWidth={imgW}
              imageHeight={imgH}
              scheduler={imageTiles.scheduler}
              revision={imageTiles.revision}
              imageSmoothingEnabled={workbenchConfig.image.smoothImage}
              mediaEnhance={mediaEnhanceParams}
              visible={!gpuUnderlayPresenting}
            />
          ) : (
            <Layer ref={bgLayerRef} name="bg" listening={false} visible={!gpuUnderlayPresenting}>
              {displayImage && (
                <KonvaImage
                  image={displayImage}
                  x={0}
                  y={0}
                  width={imgW}
                  height={imgH}
                  listening={false}
                  imageSmoothingEnabled={workbenchConfig.image.smoothImage}
                />
              )}
            </Layer>
          )}

          {!!pluginHeatmaps?.length && (
            <Layer name="plugin-heatmaps" listening={false} visible={showHeatmaps}>
              <PluginHeatmapOverlay heatmaps={pluginHeatmaps} width={imgW} height={imgH} />
            </Layer>
          )}

          {underlayLayers}

          {neighborGhostBoxes && neighborGhostBoxes.length > 0 && imgW > 0 && imgH > 0 && (
            <Layer name="neighbor-ghosts" listening={false} opacity={0.45}>
              {neighborGhostBoxes.map((ghost, idx) => {
                const stroke = classColorForCanvas(ghost.cls);
                const dash = [6 / vp.scale, 4 / vp.scale];
                const strokeWidth = Math.max(1.25, annotationVisual.strokeWidth) / vp.scale;
                const geom = ghost.geometry;
                if (geom?.type === "polygon" && geom.points.length >= 2) {
                  return (
                    <Line
                      key={`ng-${ghost.id}-${idx}`}
                      points={geom.points.flatMap(([px, py]) => [px * imgW, py * imgH])}
                      closed
                      stroke={stroke}
                      strokeWidth={strokeWidth}
                      dash={dash}
                      perfectDrawEnabled={false}
                      shadowForStrokeEnabled={false}
                    />
                  );
                }
                if (geom?.type === "polyline" && geom.points.length >= 2) {
                  return (
                    <Line
                      key={`ng-${ghost.id}-${idx}`}
                      points={geom.points.flatMap(([px, py]) => [px * imgW, py * imgH])}
                      stroke={stroke}
                      strokeWidth={strokeWidth}
                      dash={dash}
                      perfectDrawEnabled={false}
                      shadowForStrokeEnabled={false}
                    />
                  );
                }
                if (geom?.type === "rotated_bbox") {
                  return (
                    <Rect
                      key={`ng-${ghost.id}-${idx}`}
                      x={geom.cx * imgW}
                      y={geom.cy * imgH}
                      width={geom.w * imgW}
                      height={geom.h * imgH}
                      offsetX={(geom.w * imgW) / 2}
                      offsetY={(geom.h * imgH) / 2}
                      rotation={geom.angle}
                      stroke={stroke}
                      strokeWidth={strokeWidth}
                      dash={dash}
                      perfectDrawEnabled={false}
                      shadowForStrokeEnabled={false}
                    />
                  );
                }
                if (ghost.w > 0 && ghost.h > 0) {
                  return (
                    <Rect
                      key={`ng-${ghost.id}-${idx}`}
                      x={ghost.x * imgW}
                      y={ghost.y * imgH}
                      width={ghost.w * imgW}
                      height={ghost.h * imgH}
                      stroke={stroke}
                      strokeWidth={strokeWidth}
                      dash={dash}
                      perfectDrawEnabled={false}
                      shadowForStrokeEnabled={false}
                    />
                  );
                }
                return null;
              })}
            </Layer>
          )}

          <ImageStageAnnotationsLayer
            imgW={imgW}
            imgH={imgH}
            scale={vp.scale}
            readOnly={readOnly}
            selectActive={selectActive}
            userLayerListening={userLayerListening}
            canEditSavedGeometry={canEditSavedGeometry}
            hasBoundaryTrace={Boolean(boundaryTrace.trace)}
            hasPolygonSliceSession={Boolean(polygonSlice.session)}
            fadedOpacity={workbenchConfig.image.fadedOpacity}
            annotationVisual={annotationVisual}
            aiBoxes={canonicalAiBoxes}
            aiBoxById={aiBoxById}
            fadedAiIds={fadedAiIds}
            visibleSortedUserBoxes={visibleSortedUserBoxes}
            userBoxById={userBoxById}
            siblingHighlightChildBoxes={siblingHighlightChildBoxes}
            displayedPredictionMaskRecords={displayedPredictionMaskRecords}
            displayedRasterMaskRecords={displayedRasterMaskRecords}
            maskCompareStore={maskCompareStore}
            viewportBBox={viewportBBox}
            selectedId={selectedId}
            selSet={selSet}
            drag={drag}
            setDrag={setDrag}
            keypointSchema={keypointSchema}
            overrideGeom={overrideGeom}
            rotatedOverride={rotatedOverride}
            polyOverridePoints={polyOverridePoints}
            kpOverridePoints={kpOverridePoints}
            toImg={toImg}
            onSelectBox={onSelectBox}
            onUserShapeClick={handleUserShapeClick}
            onCommitPolygonGeometry={onCommitPolygonGeometry}
            onCommitKeypointGeometry={onCommitKeypointGeometry}
            konvaAnnotationIds={konvaAnnotationIds}
            gpuCommittedLabels={gpuCommittedLabels}
          />

          {!maskCompareActive &&
            tool === "mask" &&
            maskEditor?.active &&
            maskEditor.buffer &&
            !maskOperationPreviewBuffer && (
              <MaskOverlayLayer
                buffer={maskEditor.buffer}
                revision={maskEditor.revision}
                imgW={imgW}
                imgH={imgH}
                opacity={annotationVisual.fillOpacitySelected}
                color={maskEditorColor}
                visible={true}
              />
            )}
          {!maskCompareActive &&
            tool === "mask" &&
            maskEditor?.active &&
            maskEditor.backend === "tiled" && (
              <TiledMaskOverlayLayer
                tiles={maskEditor.tiledTiles}
                overview={
                  tiledMaskOverviewRecord
                    ? {
                        image: tiledMaskOverviewRecord.image,
                        x: tiledMaskOverviewRecord.bounds.x * imgW,
                        y: tiledMaskOverviewRecord.bounds.y * imgH,
                        width: tiledMaskOverviewRecord.bounds.w * imgW,
                        height: tiledMaskOverviewRecord.bounds.h * imgH,
                      }
                    : null
                }
                opacity={annotationVisual.fillOpacitySelected}
                color={maskEditorColor}
                visible={!gpuVectorActive || Boolean(tiledMaskOverviewRecord)}
              />
            )}
          {!maskCompareActive && tool === "mask" && maskOperationPreviewBuffer && (
            <MaskOverlayLayer
              buffer={maskOperationPreviewBuffer}
              revision={maskEditor?.operationPreview?.id ?? 0}
              imgW={imgW}
              imgH={imgH}
              opacity={annotationVisual.fillOpacitySelected}
              color={MASK_OPERATION_PREVIEW_COLOR}
              visible
            />
          )}
          {!maskCompareActive && tool === "mask" && maskInstancePreviewBuffer && (
            <MaskOverlayLayer
              buffer={maskInstancePreviewBuffer}
              revision={maskEditor?.instanceOperationPreview?.id ?? 0}
              imgW={imgW}
              imgH={imgH}
              opacity={annotationVisual.fillOpacitySelected}
              color={MASK_INSTANCE_PREVIEW_COLOR}
              visible
            />
          )}

          {historicalShapes && historicalShapes.length > 0 && (
            <Layer name="historical-canvas" listening={false} opacity={0.5}>
              {historicalShapes.map((shape, idx) => {
                const flat: number[] = [];
                for (let i = 0; i < shape.points.length; i += 2) {
                  flat.push(shape.points[i] * imgW, shape.points[i + 1] * imgH);
                }
                return (
                  <Line
                    key={`hist-${idx}`}
                    points={flat}
                    stroke={shape.stroke ?? "#ef4444"}
                    strokeWidth={3 / vp.scale}
                    lineCap="round"
                    lineJoin="round"
                    tension={0.3}
                    dash={[6 / vp.scale, 4 / vp.scale]}
                  />
                );
              })}
            </Layer>
          )}

          <CanvasDrawingLayer
            shapes={canvasShapes ?? []}
            draftStroke={drag?.kind === "canvasStroke" ? drag.points : null}
            draftColor={canvasStroke}
            imgW={imgW}
            imgH={imgH}
            scale={vp.scale}
            editable={canvasEditable && tool === "canvas"}
          />

          <ImageStageOverlayLayer
            imgW={imgW}
            imgH={imgH}
            scale={vp.scale}
            tool={tool}
            activeClass={activeClass}
            pendingColor={pendingColor}
            annotationVisual={annotationVisual}
            boundaryTrace={boundaryTrace}
            polygonSlice={polygonSlice}
            polygonDraft={polygonDraft}
            polygonCursor={polygonCursor}
            snapIndicator={snapIndicator}
            keypointDraft={keypointDraft}
            keypointSchema={keypointSchema}
            drawingPreview={drawingPreview}
            samPreview={samPreview}
            drag={drag}
            maskCompareActive={maskCompareActive}
            maskEditor={maskEditor}
            pluginCandidates={pluginCandidates}
            samCandidates={samCandidates}
            samActiveIdx={samActiveIdx}
            displayedSamMaskRecords={displayedSamMaskRecords}
            samSubTool={samSubTool}
            samSessionPoints={samSessionPoints}
            samSessionScribbles={samSessionScribbles}
            samSessionExemplars={samSessionExemplars}
            pendingDrawing={pendingDrawing}
            customMaskCursorActive={customMaskCursorActive}
            maskCursorNodeRef={maskCursorNodeRef}
            maskCursorVisible={maskCursorVisible}
          />
          {(issuePixelFeedbacks && issuePixelFeedbacks.length > 0) || issuePinDropArmed ? (
            <IssueLayer
              pixelIssues={(issuePixelFeedbacks ?? []).filter(
                (f) => f.kind === "issue" && f.anchor_type === "pixel" && !!f.anchor_position,
              )}
              imgW={imgW}
              imgH={imgH}
              scale={vp.scale}
              highlightId={highlightIssueId ?? null}
              onPinClick={onIssuePinClick}
              armedForDrop={!!issuePinDropArmed}
              onDrop={onIssuePinDrop}
            />
          ) : null}
          {overlayLayers}
        </ImageCanvasStage>
        {rasterMaskIssues.length > 0 && (
          <div
            className="pointer-events-auto absolute right-3 top-3 z-popover max-w-80 rounded-md border border-border bg-card p-2 text-sm text-foreground shadow-md"
            role="status"
            aria-label="Mask 加载状态"
          >
            {rasterMaskIssues.map(({ id, status }) => (
              <div key={id} className="flex items-center gap-2">
                <span className="min-w-0 flex-1 truncate">
                  {userBoxById.get(id)?.cls ?? aiBoxById.get(id)?.cls ?? "Mask"}
                  ：
                  <CopyableError message={status.message} truncate />
                </span>
                {status.retryable && (
                  <button
                    type="button"
                    className="rounded border border-border px-2 py-1 hover:bg-muted"
                    onClick={() => onRetryRasterMask?.(id)}
                    aria-label={`重试 Mask ${id}`}
                  >
                    重试
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {commentBadgeAnnotations.length > 0 && (
        <ImageStageCommentBadges
          annotations={commentBadgeAnnotations}
          rasterMaskRecords={displayedRasterMaskRecords}
          counts={annotationCommentCounts}
          imgW={imgW}
          imgH={imgH}
          vp={vp}
          viewportSize={vpSize}
          selectedIds={selSet}
          onOpenAnnotationComments={onOpenAnnotationComments}
          interactive={
            selectActive &&
            !pendingDrawing &&
            !polygonSlice.session &&
            !boundaryTrace.trace &&
            !issuePinDropArmed &&
            !drag
          }
        />
      )}

      {tool !== "magic-box" &&
        onRefineSamCandidate &&
        samCandidates &&
        samCandidates.length > 0 &&
        (() => {
          const cand = samCandidates[samActiveIdx];
          if (!cand || cand.type !== "polygonlabels" || !cand.points || cand.points.length < 3)
            return null;
          let minX = Infinity,
            minY = Infinity,
            maxX = -Infinity;
          for (const [x, y] of cand.points) {
            if (x < minX) minX = x;
            if (y < minY) minY = y;
            if (x > maxX) maxX = x;
          }
          if (!isFinite(minX)) return null;
          const left = maxX * imgW * vp.scale + vp.tx;
          const top = minY * imgH * vp.scale + vp.ty;
          return (
            <SamRefineButton
              left={left}
              top={top}
              onClick={(e) => {
                e.stopPropagation();
                onRefineSamCandidate(samActiveIdx);
              }}
            />
          );
        })()}

      {selectedBox && !readOnly && !pendingDrawing && selectActive && isSelectedAi && (
        <SelectionOverlay
          box={selectedBox}
          isAi
          imgW={imgW}
          imgH={imgH}
          vp={vp}
          onAccept={onAcceptPrediction ? () => onAcceptPrediction(selectedBox as AiBox) : undefined}
          onReject={() => onRejectPrediction?.(selectedBox as AiBox)}
        />
      )}

      <ContextMenu
        open={contextMenu.open && contextMenuItems.length > 0}
        x={contextMenu.x}
        y={contextMenu.y}
        trigger={containerRef.current}
        items={contextMenuItems}
        onClose={closeContextMenu}
      />

      {overlay}
    </div>
  );
}
