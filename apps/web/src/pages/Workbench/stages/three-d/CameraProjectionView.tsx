import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { classColor, getTrackColor, hexToRgba } from "@/pages/Workbench/stage/colors";
import type { MediaEnhanceFullParams } from "@/pages/Workbench/stage/shared/mediaImageEnhancer";
import { projectSingleBoxToCameraPixelsNearClipped } from "@/pages/Workbench/engine-gpu/Camera3DProjectionGpuPass";
import { LazyMediaGpuUnderlay } from "@/pages/Workbench/engine-gpu/LazyMediaGpuUnderlay";
import { getSharedCameraThumbnailProjector } from "@/pages/Workbench/engine-gpu/sharedCameraThumbnailProjector";
import type { SharedPointPositionSnapshot } from "@/pages/Workbench/engine-gpu/sharedPointPositionBuffer";
import { useUnifiedWebGpuExperiment } from "@/pages/Workbench/engine-gpu/unifiedGpuExperiment";
import type { NormalizedCameraBbox } from "@/api/generated";
import type { AnnotationResponse, SensorCalibration } from "@/types";

import { CAMERA_PREVIEW_MAX_WIDTH } from "./pointCloudAssetCache";
import { useCameraDisplayBitmap, useCameraOriginalImage } from "./useCameraOriginalImage";
import { useOriginalAssetOwner } from "./useOriginalAssetOwner";
import { extractOriginalContentId } from "./pointCloudTiming";

import { BOX_FRONT_FACE_DIAGONALS, BOX_FRONT_FACE_EDGES, psrToCorners } from "./geometry/box3d";
import { BOX_EDGES, projectPoints, unprojectPixelAtDepth } from "./geometry/projection";
import { normalizeRect, type SeedRect } from "./geometry/frustum";
import { buildDepthRaster, sampleDepth, type DepthRaster } from "./geometry/depthmap";
import type { Psr } from "./geometry/triview";
import type { LiveDraftPsr, LiveDraftPsrStore } from "./liveDraftPsrStore";
import type { SceneBox } from "./PointCloudScene";

export interface CameraProjectionGpuContextValue {
  readonly sharedPointSnapshot: SharedPointPositionSnapshot | null;
  readonly liveDraftPsrStore: LiveDraftPsrStore | null;
}

const DEFAULT_CAMERA_PROJECTION_GPU_CONTEXT: CameraProjectionGpuContextValue = {
  sharedPointSnapshot: null,
  liveDraftPsrStore: null,
};

const CameraProjectionGpuContext = createContext<CameraProjectionGpuContextValue>(
  DEFAULT_CAMERA_PROJECTION_GPU_CONTEXT,
);

export function CameraProjectionGpuProvider({
  value,
  children,
}: {
  readonly value: CameraProjectionGpuContextValue;
  readonly children: ReactNode;
}) {
  return (
    <CameraProjectionGpuContext.Provider value={value}>
      {children}
    </CameraProjectionGpuContext.Provider>
  );
}

const CAMERA_ITEM = "m-0 shrink-0";
const CAMERA_ITEM_EXPANDED = "flex max-h-full w-fit max-w-full flex-col items-center";
const CAMERA_VIEW = "relative bg-muted leading-none";
const CAMERA_VIEW_THUMBNAIL = "w-full";
const CAMERA_VIEW_EXPANDED = "w-fit max-w-full";
const CAMERA_CANVAS = "absolute inset-0 cursor-pointer touch-none";
const CAMERA_CANVAS_SEED = "cursor-crosshair";
const CAMERA_CANVAS_BLOCKED = "cursor-wait";
const CAMERA_IMG = "block";
const CAMERA_IMG_THUMBNAIL = "h-auto w-full object-cover";
const CAMERA_IMG_EXPANDED =
  "h-auto max-h-[min(70vh,calc(var(--camera-edit-height,100vh)-124px))] w-auto max-w-full object-contain";
const CAMERA_LOADING =
  "absolute inset-0 flex items-center justify-center text-sm text-muted-foreground";
const CAMERA_FIGCAPTION =
  "min-h-5 content-center text-center text-xs break-words text-muted-foreground";

const CAMERA_CLAHE_ENHANCE_PARAMS: MediaEnhanceFullParams = {
  brightness: 1.05,
  contrast: 1.1,
  gamma: 1.1,
  invert: false,
  clahe: { enabled: true, clipLimit: 2.5, tilesX: 8, tilesY: 8 },
  rawCssFilter: "",
};

interface CameraProjectionViewProps {
  role?: string;
  name: string;
  imageUrl: string | null | undefined;
  imageWidth?: number | null;
  imageHeight?: number | null;
  imageContentId?: string | null;
  imageFrameIndex?: number | null;
  playbackActive?: boolean;
  onDisplayedImageChange?: (detail: {
    role: string;
    contentId: string | null;
    frameIndex: number | null;
    ready: boolean;
  }) => void;
  calibration?: SensorCalibration | null;
  boxes: SceneBox[];
  highlightedIds: Set<string>;
  onSelectBox: (id: string | null, opts?: { shift?: boolean }) => void;
  cameraAnnotations?: readonly AnnotationResponse[];
  selectedCameraAnnotationId?: string | null;
  onOpenCamera2D?: (role: string, annotationId?: string) => void;
  bestForSelected?: boolean;
  getPointPositions?: () => Float32Array;
  sharedPointSnapshot?: SharedPointPositionSnapshot | null;
  liveDraftPsrStore?: LiveDraftPsrStore | null;
  showDepth?: boolean;
  pointDensity?: number;
  enhanceContrast?: boolean;
  seedMode?: boolean;
  interactionDisabled?: boolean;
  onSeedBox?: (rect: SeedRect, calibration: SensorCalibration) => void;
  editableBox?: SceneBox | null;
  onEditPsr?: (psr: Psr, commit: boolean) => void;
  onCancelEditPsr?: (boxId: string, original: Psr) => void;
  onEditError?: () => void;
  manualBbox?: NormalizedCameraBbox | null;
  manualBboxMode?: boolean;
  manualBboxStale?: boolean;
  onManualBboxCommit?: (bbox: NormalizedCameraBbox) => void;
  expanded?: boolean;
  fitToPanel?: boolean;
  visible?: boolean;
}

const MIN_VISIBLE_FOR_HIT = 3;
const EMPTY_CAMERA_ANNOTATIONS: readonly AnnotationResponse[] = [];
const POLYLINE_HIT_PAD_PX = 4;
const KEYPOINT_HIT_PAD_PX = 6;

function setCanvasDash(ctx: CanvasRenderingContext2D, segments: number[]): void {
  if (typeof ctx.setLineDash === "function") {
    ctx.setLineDash(segments);
  }
}

const MIN_SEED_DRAG_PX = 5;

const EDIT_HANDLE_RADIUS_PX = 7;
const EDIT_HANDLE_HIT_RADIUS_PX = 20;
const EDIT_DRAG_THRESHOLD_PX = 0.5;
const MANUAL_HANDLE_SIZE_PX = 7;
const MANUAL_HANDLE_HIT_PX = 12;
const MIN_MANUAL_BBOX_RATIO = 0.005;

type ManualHandle = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w";

interface ManualBboxDisplayRect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

interface ManualBboxDrag {
  pointerId: number;
  kind: "create" | "move" | "resize";
  handle?: ManualHandle;
  start: { x: number; y: number };
  original: NormalizedCameraBbox | null;
  latest: NormalizedCameraBbox | null;
  moved: boolean;
}

function manualHandlePoints(rect: ManualBboxDisplayRect) {
  const cx = (rect.x0 + rect.x1) / 2;
  const cy = (rect.y0 + rect.y1) / 2;
  return {
    nw: { x: rect.x0, y: rect.y0 },
    n: { x: cx, y: rect.y0 },
    ne: { x: rect.x1, y: rect.y0 },
    e: { x: rect.x1, y: cy },
    se: { x: rect.x1, y: rect.y1 },
    s: { x: cx, y: rect.y1 },
    sw: { x: rect.x0, y: rect.y1 },
    w: { x: rect.x0, y: cy },
  } satisfies Record<ManualHandle, { x: number; y: number }>;
}

function hitManualHandle(
  rect: ManualBboxDisplayRect,
  point: { x: number; y: number },
): ManualHandle | null {
  let best: { handle: ManualHandle; distance: number } | null = null;
  for (const [handle, candidate] of Object.entries(manualHandlePoints(rect)) as Array<
    [ManualHandle, { x: number; y: number }]
  >) {
    const distance = Math.hypot(point.x - candidate.x, point.y - candidate.y);
    if (distance <= MANUAL_HANDLE_HIT_PX && (!best || distance < best.distance)) {
      best = { handle, distance };
    }
  }
  return best?.handle ?? null;
}

function normalizedBboxFromPoints(
  start: { x: number; y: number },
  end: { x: number; y: number },
  width: number,
  height: number,
): NormalizedCameraBbox | null {
  const x0 = Math.max(0, Math.min(1, Math.min(start.x, end.x) / width));
  const y0 = Math.max(0, Math.min(1, Math.min(start.y, end.y) / height));
  const x1 = Math.max(0, Math.min(1, Math.max(start.x, end.x) / width));
  const y1 = Math.max(0, Math.min(1, Math.max(start.y, end.y) / height));
  if (x1 - x0 < MIN_MANUAL_BBOX_RATIO || y1 - y0 < MIN_MANUAL_BBOX_RATIO) return null;
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

function moveManualBbox(bbox: NormalizedCameraBbox, dx: number, dy: number): NormalizedCameraBbox {
  return {
    ...bbox,
    x: Math.max(0, Math.min(1 - bbox.w, bbox.x + dx)),
    y: Math.max(0, Math.min(1 - bbox.h, bbox.y + dy)),
  };
}

function resizeManualBbox(
  bbox: NormalizedCameraBbox,
  handle: ManualHandle,
  dx: number,
  dy: number,
): NormalizedCameraBbox {
  let x0 = bbox.x;
  let y0 = bbox.y;
  let x1 = bbox.x + bbox.w;
  let y1 = bbox.y + bbox.h;
  if (handle.includes("w")) x0 = Math.min(x1 - MIN_MANUAL_BBOX_RATIO, Math.max(0, x0 + dx));
  if (handle.includes("e")) x1 = Math.max(x0 + MIN_MANUAL_BBOX_RATIO, Math.min(1, x1 + dx));
  if (handle.includes("n")) y0 = Math.min(y1 - MIN_MANUAL_BBOX_RATIO, Math.max(0, y0 + dy));
  if (handle.includes("s")) y1 = Math.max(y0 + MIN_MANUAL_BBOX_RATIO, Math.min(1, y1 + dy));
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

interface CameraEditDrag {
  pointerId: number;
  boxId: string;
  cameraName: string;
  calibration: SensorCalibration;
  depth: number;
  pixelOffset: readonly [number, number];
  start: { x: number; y: number };
  original: Psr;
  latest: Psr;
  moved: boolean;
  errorShown: boolean;
}

interface CameraHitBox {
  id: string;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  area: number;
}

function computeCamera2DAnnotationHit(
  ann: AnnotationResponse,
  cssW: number,
  cssH: number,
): CameraHitBox | null {
  if (ann.is_hidden || ann.is_active === false) return null;
  const g = ann.geometry;
  if (g.type === "bbox") {
    const x = g.x * cssW;
    const y = g.y * cssH;
    const w = g.w * cssW;
    const h = g.h * cssH;
    return {
      id: ann.id,
      x0: x,
      y0: y,
      x1: x + w,
      y1: y + h,
      area: Math.max(1, w * h),
    };
  }
  if (g.type === "rotated_bbox") {
    const cx = g.cx * cssW;
    const cy = g.cy * cssH;
    const hw = (g.w * cssW) / 2;
    const hh = (g.h * cssH) / 2;
    const rad = (g.angle * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const x0 = cx - hw * cos + hh * sin;
    const y0 = cy - hw * sin - hh * cos;
    const x1 = cx + hw * cos + hh * sin;
    const y1 = cy + hw * sin - hh * cos;
    const x2 = cx + hw * cos - hh * sin;
    const y2 = cy + hw * sin + hh * cos;
    const x3 = cx - hw * cos - hh * sin;
    const y3 = cy - hw * sin + hh * cos;
    const minX = Math.min(x0, x1, x2, x3);
    const minY = Math.min(y0, y1, y2, y3);
    const maxX = Math.max(x0, x1, x2, x3);
    const maxY = Math.max(y0, y1, y2, y3);
    return {
      id: ann.id,
      x0: minX,
      y0: minY,
      x1: maxX,
      y1: maxY,
      area: Math.max(1, (maxX - minX) * (maxY - minY)),
    };
  }
  if (g.type === "polygon") {
    const pts = g.points;
    if (pts.length < 2) return null;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let p = 0; p < pts.length; p += 1) {
      const px = pts[p][0] * cssW;
      const py = pts[p][1] * cssH;
      if (px < minX) minX = px;
      if (py < minY) minY = py;
      if (px > maxX) maxX = px;
      if (py > maxY) maxY = py;
    }
    return {
      id: ann.id,
      x0: minX,
      y0: minY,
      x1: maxX,
      y1: maxY,
      area: Math.max(1, (maxX - minX) * (maxY - minY)),
    };
  }
  if (g.type === "multi_polygon") {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let hasPoints = false;
    for (let pi = 0; pi < g.polygons.length; pi += 1) {
      const poly = g.polygons[pi];
      if (poly.points.length < 2) continue;
      hasPoints = true;
      for (let p = 0; p < poly.points.length; p += 1) {
        const px = poly.points[p][0] * cssW;
        const py = poly.points[p][1] * cssH;
        if (px < minX) minX = px;
        if (py < minY) minY = py;
        if (px > maxX) maxX = px;
        if (py > maxY) maxY = py;
      }
    }
    if (!hasPoints) return null;
    return {
      id: ann.id,
      x0: minX,
      y0: minY,
      x1: maxX,
      y1: maxY,
      area: Math.max(1, (maxX - minX) * (maxY - minY)),
    };
  }
  if (g.type === "polyline") {
    const pts = g.points;
    if (pts.length < 2) return null;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let p = 0; p < pts.length; p += 1) {
      const px = pts[p][0] * cssW;
      const py = pts[p][1] * cssH;
      if (px < minX) minX = px;
      if (py < minY) minY = py;
      if (px > maxX) maxX = px;
      if (py > maxY) maxY = py;
    }
    return {
      id: ann.id,
      x0: minX - POLYLINE_HIT_PAD_PX,
      y0: minY - POLYLINE_HIT_PAD_PX,
      x1: maxX + POLYLINE_HIT_PAD_PX,
      y1: maxY + POLYLINE_HIT_PAD_PX,
      area: Math.max(
        1,
        (maxX - minX + POLYLINE_HIT_PAD_PX * 2) * (maxY - minY + POLYLINE_HIT_PAD_PX * 2),
      ),
    };
  }
  if (g.type === "keypoint") {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let visiblePts = 0;
    for (let p = 0; p < g.points.length; p += 1) {
      const pt = g.points[p];
      if (pt.v <= 0) continue;
      visiblePts += 1;
      const px = pt.x * cssW;
      const py = pt.y * cssH;
      if (px < minX) minX = px;
      if (py < minY) minY = py;
      if (px > maxX) maxX = px;
      if (py > maxY) maxY = py;
    }
    if (visiblePts <= 0) return null;
    return {
      id: ann.id,
      x0: minX - KEYPOINT_HIT_PAD_PX,
      y0: minY - KEYPOINT_HIT_PAD_PX,
      x1: maxX + KEYPOINT_HIT_PAD_PX,
      y1: maxY + KEYPOINT_HIT_PAD_PX,
      area: Math.max(
        1,
        (maxX - minX + KEYPOINT_HIT_PAD_PX * 2) * (maxY - minY + KEYPOINT_HIT_PAD_PX * 2),
      ),
    };
  }
  return null;
}

function isBitmapCanvasSupported(): boolean {
  return typeof createImageBitmap === "function";
}

interface RetainedCameraFrame {
  ownerKey: string;
  sourceUrl: string;
  displayUrl?: string;
  bitmap?: ImageBitmap;
  naturalWidth: number;
  naturalHeight: number;
  contentId: string | null;
  frameIndex: number | null;
}

export const CameraProjectionView = memo(function CameraProjectionView({
  role,
  name,
  imageUrl,
  imageWidth = null,
  imageHeight = null,
  imageContentId,
  imageFrameIndex = null,
  playbackActive = false,
  onDisplayedImageChange,
  calibration,
  boxes,
  highlightedIds,
  onSelectBox,
  cameraAnnotations = EMPTY_CAMERA_ANNOTATIONS,
  selectedCameraAnnotationId = null,
  onOpenCamera2D,
  bestForSelected = false,
  getPointPositions,
  sharedPointSnapshot,
  liveDraftPsrStore,
  showDepth = false,
  pointDensity = 0,
  enhanceContrast = false,
  seedMode = false,
  interactionDisabled = false,
  onSeedBox,
  editableBox = null,
  onEditPsr,
  onCancelEditPsr,
  onEditError,
  manualBbox = null,
  manualBboxMode = false,
  manualBboxStale = false,
  onManualBboxCommit,
  expanded = false,
  fitToPanel = false,
  visible = true,
}: CameraProjectionViewProps) {
  const bitmapCanvasSupported = isBitmapCanvasSupported();
  const gpuContext = useContext(CameraProjectionGpuContext);
  const effectiveSharedPointSnapshot =
    sharedPointSnapshot !== undefined ? sharedPointSnapshot : gpuContext.sharedPointSnapshot;
  const effectiveLiveDraftPsrStore =
    liveDraftPsrStore !== undefined ? liveDraftPsrStore : gpuContext.liveDraftPsrStore;
  const unifiedGpuEnabled = useUnifiedWebGpuExperiment();
  const thumbnailInstanceId = useId();
  const thumbnailKey = `${role ?? name}:${thumbnailInstanceId}`;
  const [gpuThumbnailState, setGpuThumbnailState] = useState<"probing" | "ready" | "fallback">(
    () => {
      if (!unifiedGpuEnabled) return "fallback";
      if (getSharedCameraThumbnailProjector().isReady()) return "ready";
      if (typeof navigator !== "undefined" && "gpu" in navigator) return "probing";
      return "fallback";
    },
  );
  const ownerKey = useOriginalAssetOwner();
  const imgRef = useRef<HTMLImageElement>(null);
  const photoCanvasRef = useRef<HTMLCanvasElement>(null);
  const lastPaintedBitmapRef = useRef<ImageBitmap | null>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const seedStartRef = useRef<{ x: number; y: number } | null>(null);
  const seedRectRef = useRef<SeedRect | null>(null);
  const editHandleRef = useRef<{ x: number; y: number } | null>(null);
  const editDragRef = useRef<CameraEditDrag | null>(null);
  const manualDragRef = useRef<ManualBboxDrag | null>(null);
  const manualDraftRef = useRef<NormalizedCameraBbox | null>(null);
  const manualRectRef = useRef<ManualBboxDisplayRect | null>(null);
  const suppressClickRef = useRef(false);
  const hitBoxesRef = useRef<CameraHitBox[]>([]);
  const camera2DHitsRef = useRef<CameraHitBox[]>([]);
  const [raster, setRaster] = useState<DepthRaster | null>(null);
  const [natSize, setNatSize] = useState<{ w: number; h: number } | null>(null);
  const [loadedImageUrl, setLoadedImageUrl] = useState<string | null>(null);
  const [failedImageUrl, setFailedImageUrl] = useState<string | null>(null);
  const [hover, setHover] = useState<{ depth: number; point: [number, number, number] } | null>(
    null,
  );
  const bitmapLane = playbackActive ? "prefetch" : "active";
  const displayBitmap = useCameraDisplayBitmap(bitmapCanvasSupported && visible ? imageUrl : null, {
    lane: bitmapLane,
    maxWidth: expanded ? undefined : CAMERA_PREVIEW_MAX_WIDTH,
    naturalWidth: imageWidth,
    naturalHeight: imageHeight,
  });
  const originalImage = useCameraOriginalImage(
    !bitmapCanvasSupported && visible ? imageUrl : null,
    {
      lane: bitmapLane,
    },
  );
  const incomingContentId = imageContentId ?? extractOriginalContentId(imageUrl);
  const retainedRef = useRef<RetainedCameraFrame | undefined>(undefined);
  if (retainedRef.current && retainedRef.current.ownerKey !== ownerKey) {
    retainedRef.current = undefined;
  }
  if (!imageUrl) {
    retainedRef.current = undefined;
  } else if (bitmapCanvasSupported) {
    if (displayBitmap.bitmap && displayBitmap.source === imageUrl) {
      retainedRef.current = {
        ownerKey,
        sourceUrl: imageUrl,
        bitmap: displayBitmap.bitmap,
        naturalWidth: displayBitmap.naturalWidth ?? displayBitmap.bitmap.width,
        naturalHeight: displayBitmap.naturalHeight ?? displayBitmap.bitmap.height,
        contentId: incomingContentId,
        frameIndex: imageFrameIndex,
      };
    }
  } else if (originalImage.url) {
    retainedRef.current = {
      ownerKey,
      sourceUrl: imageUrl,
      displayUrl: originalImage.url,
      naturalWidth: originalImage.width ?? imageWidth ?? 0,
      naturalHeight: originalImage.height ?? imageHeight ?? 0,
      contentId: incomingContentId,
      frameIndex: imageFrameIndex,
    };
  }

  const incomingFailed = bitmapCanvasSupported
    ? Boolean(displayBitmap.failed)
    : Boolean(originalImage.failed);
  const activeRetained = incomingFailed ? undefined : retainedRef.current;
  const activeBitmap = bitmapCanvasSupported
    ? displayBitmap.bitmap && displayBitmap.source === imageUrl
      ? displayBitmap.bitmap
      : activeRetained?.bitmap
    : undefined;
  const displayUrl = bitmapCanvasSupported
    ? undefined
    : (originalImage.url ?? activeRetained?.displayUrl);
  const displayedSourceUrl = bitmapCanvasSupported
    ? displayBitmap.bitmap && displayBitmap.source === imageUrl
      ? imageUrl
      : activeRetained?.sourceUrl
    : originalImage.url
      ? imageUrl
      : activeRetained?.sourceUrl;
  const displayedContentId = bitmapCanvasSupported
    ? displayBitmap.bitmap && displayBitmap.source === imageUrl
      ? incomingContentId
      : (activeRetained?.contentId ?? null)
    : originalImage.url
      ? incomingContentId
      : (activeRetained?.contentId ?? null);
  const displayedFrameIndex = bitmapCanvasSupported
    ? displayBitmap.bitmap && displayBitmap.source === imageUrl
      ? imageFrameIndex
      : (activeRetained?.frameIndex ?? null)
    : originalImage.url
      ? imageFrameIndex
      : (activeRetained?.frameIndex ?? null);
  const imageFailed =
    !imageUrl ||
    incomingFailed ||
    (!bitmapCanvasSupported && Boolean(displayUrl) && failedImageUrl === displayUrl);
  const preDecodedReady = Boolean(
    !bitmapCanvasSupported &&
    originalImage.url &&
    originalImage.preDecoded &&
    displayUrl === originalImage.url,
  );
  const imageReady = bitmapCanvasSupported
    ? Boolean(activeBitmap) && !imageFailed
    : Boolean(displayUrl) && !imageFailed && (loadedImageUrl === displayUrl || preDecodedReady);
  const isLagging = Boolean(
    imageReady && imageUrl && displayedSourceUrl && displayedSourceUrl !== imageUrl,
  );
  const [showLagBadge, setShowLagBadge] = useState(false);
  useEffect(() => {
    if (!playbackActive || !isLagging) {
      setShowLagBadge(false);
      return;
    }
    const timer = window.setTimeout(() => setShowLagBadge(true), 350);
    return () => window.clearTimeout(timer);
  }, [isLagging, playbackActive]);

  const onDisplayedImageChangeRef = useRef(onDisplayedImageChange);
  onDisplayedImageChangeRef.current = onDisplayedImageChange;
  const lastReportedDisplayKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!visible || !role || !imageReady || !displayedSourceUrl) return;
    const displayKey = `${role}:${displayedContentId ?? ""}:${displayedFrameIndex ?? ""}:${displayedSourceUrl}`;
    if (lastReportedDisplayKeyRef.current === displayKey) return;
    let cancelled = false;
    const rafId = window.requestAnimationFrame(() => {
      if (cancelled) return;
      lastReportedDisplayKeyRef.current = displayKey;
      onDisplayedImageChangeRef.current?.({
        role,
        contentId: displayedContentId,
        frameIndex: displayedFrameIndex,
        ready: true,
      });
    });
    return () => {
      cancelled = true;
      window.cancelAnimationFrame(rafId);
    };
  }, [visible, role, imageReady, displayedSourceUrl, displayedContentId, displayedFrameIndex]);

  const bitmapNatW = bitmapCanvasSupported
    ? displayBitmap.bitmap && displayBitmap.source === imageUrl
      ? (displayBitmap.naturalWidth ?? displayBitmap.bitmap.width)
      : (activeRetained?.naturalWidth ?? 0)
    : 0;
  const bitmapNatH = bitmapCanvasSupported
    ? displayBitmap.bitmap && displayBitmap.source === imageUrl
      ? (displayBitmap.naturalHeight ?? displayBitmap.bitmap.height)
      : (activeRetained?.naturalHeight ?? 0)
    : 0;
  const effectiveNatSize = useMemo(
    () =>
      bitmapCanvasSupported
        ? bitmapNatW > 0 && bitmapNatH > 0
          ? { w: bitmapNatW, h: bitmapNatH }
          : null
        : (natSize ??
          (preDecodedReady && originalImage.width && originalImage.height
            ? { w: originalImage.width, h: originalImage.height }
            : null)),
    [
      bitmapCanvasSupported,
      bitmapNatH,
      bitmapNatW,
      natSize,
      originalImage.height,
      originalImage.width,
      preDecodedReady,
    ],
  );

  useEffect(() => {
    if (bitmapCanvasSupported) {
      setHover(null);
      return;
    }
    setNatSize(
      preDecodedReady && originalImage.width && originalImage.height
        ? { w: originalImage.width, h: originalImage.height }
        : null,
    );
    setHover(null);
  }, [
    bitmapCanvasSupported,
    displayUrl,
    preDecodedReady,
    originalImage.width,
    originalImage.height,
  ]);

  useLayoutEffect(() => {
    if (!bitmapCanvasSupported) return;
    const photoCanvas = photoCanvasRef.current;
    if (!visible || !photoCanvas || !activeBitmap || imageFailed) {
      lastPaintedBitmapRef.current = null;
      return;
    }
    if (lastPaintedBitmapRef.current === activeBitmap) return;
    const targetW = activeBitmap.width;
    const targetH = activeBitmap.height;
    if (targetW <= 0 || targetH <= 0) return;
    if (photoCanvas.width !== targetW) photoCanvas.width = targetW;
    if (photoCanvas.height !== targetH) photoCanvas.height = targetH;
    const ctx = photoCanvas.getContext("2d", { alpha: false });
    if (!ctx) return;
    ctx.drawImage(activeBitmap, 0, 0, targetW, targetH);
    lastPaintedBitmapRef.current = activeBitmap;
  }, [activeBitmap, bitmapCanvasSupported, imageFailed, visible]);

  const [showLoadingBadge, setShowLoadingBadge] = useState(false);
  const transientLoading = visible && !imageReady && !imageFailed;
  useEffect(() => {
    if (!transientLoading) {
      setShowLoadingBadge(false);
      return;
    }
    const timer = window.setTimeout(() => setShowLoadingBadge(true), 300);
    return () => window.clearTimeout(timer);
  }, [transientLoading, imageUrl]);

  useEffect(() => {
    if (!visible) return;
    const depthPositions = showDepth ? getPointPositions?.() : undefined;
    if (
      imageReady &&
      !isLagging &&
      showDepth &&
      depthPositions &&
      calibration &&
      effectiveNatSize
    ) {
      setRaster(
        buildDepthRaster(depthPositions, calibration, effectiveNatSize.w, effectiveNatSize.h),
      );
    } else {
      setRaster(null);
      setHover(null);
    }
  }, [visible, imageReady, isLagging, showDepth, getPointPositions, calibration, effectiveNatSize]);

  const wantsGpuThumbnailProjection = Boolean(
    unifiedGpuEnabled &&
    visible &&
    imageReady &&
    !isLagging &&
    calibration &&
    !showDepth &&
    (boxes.length > 0 || (pointDensity > 0 && effectiveSharedPointSnapshot)),
  );

  useEffect(() => {
    if (!wantsGpuThumbnailProjection) {
      setGpuThumbnailState("fallback");
      return;
    }
    const projector = getSharedCameraThumbnailProjector();
    const release = projector.retain(thumbnailKey);
    let cancelled = false;
    if (projector.isReady()) {
      setGpuThumbnailState("ready");
    } else {
      void projector.ensureReady().then((ready) => {
        if (!cancelled) {
          setGpuThumbnailState(ready ? "ready" : "fallback");
        }
      });
    }
    return () => {
      cancelled = true;
      projector.cancel(thumbnailKey);
      release();
    };
  }, [thumbnailKey, wantsGpuThumbnailProjection]);

  const applyLiveDraftToBox = useCallback(
    (box: SceneBox, liveDraft: LiveDraftPsr | null): SceneBox => {
      if (!liveDraft || liveDraft.id !== box.id) return box;
      return {
        ...box,
        center: [liveDraft.psr.center[0], liveDraft.psr.center[1], liveDraft.psr.center[2]],
        size: [
          Math.abs(liveDraft.psr.size[0]),
          Math.abs(liveDraft.psr.size[1]),
          Math.abs(liveDraft.psr.size[2]),
        ],
        rotation: [liveDraft.psr.rotation[0], liveDraft.psr.rotation[1], liveDraft.psr.rotation[2]],
      };
    },
    [],
  );

  const syncInteractiveHitTables = useCallback(
    (cssW: number, cssH: number, sx: number, sy: number, useNearClipped3d: boolean) => {
      const liveDraft = effectiveLiveDraftPsrStore?.get() ?? null;
      const effectiveEditableBox = editableBox ? applyLiveDraftToBox(editableBox, liveDraft) : null;
      let nextEditHandle: { x: number; y: number } | null = null;
      if (
        calibration &&
        effectiveEditableBox &&
        onEditPsr &&
        onCancelEditPsr &&
        !seedMode &&
        !manualBboxMode
      ) {
        const projected = projectPoints([effectiveEditableBox.center], calibration);
        const [u, v] = projected.pixels[0];
        const x = u * sx;
        const y = v * sy;
        if (
          projected.visible[0] &&
          Number.isFinite(x) &&
          Number.isFinite(y) &&
          x >= 0 &&
          x <= cssW &&
          y >= 0 &&
          y <= cssH
        ) {
          nextEditHandle = { x, y };
        }
      }

      const nextHitBoxes: CameraHitBox[] = [];
      if (calibration) {
        const ordered = [...boxes].sort(
          (a, b) => Number(highlightedIds.has(a.id)) - Number(highlightedIds.has(b.id)),
        );
        for (const rawBox of ordered) {
          const b = applyLiveDraftToBox(rawBox, liveDraft);
          const hl = highlightedIds.has(b.id);
          if (useNearClipped3d) {
            const nearClipped = projectSingleBoxToCameraPixelsNearClipped(b, calibration, hl);
            if (!nearClipped) continue;
            let x0 = Infinity;
            let y0 = Infinity;
            let x1 = -Infinity;
            let y1 = -Infinity;
            for (const seg of nearClipped.edges) {
              x0 = Math.min(x0, seg.u0 * sx, seg.u1 * sx);
              y0 = Math.min(y0, seg.v0 * sy, seg.v1 * sy);
              x1 = Math.max(x1, seg.u0 * sx, seg.u1 * sx);
              y1 = Math.max(y1, seg.v0 * sy, seg.v1 * sy);
            }
            if (Number.isFinite(x0) && Number.isFinite(y0)) {
              nextHitBoxes.push({
                id: b.id,
                x0,
                y0,
                x1,
                y1,
                area: Math.max(1, (x1 - x0) * (y1 - y0)),
              });
            }
            continue;
          }
          const corners = psrToCorners(b.center, b.size, b.rotation);
          const { pixels, visible: vis } = projectPoints(corners, calibration);
          let x0 = Infinity;
          let y0 = Infinity;
          let x1 = -Infinity;
          let y1 = -Infinity;
          let visCount = 0;
          for (let k = 0; k < pixels.length; k += 1) {
            if (!vis[k]) continue;
            visCount += 1;
            const px = pixels[k][0] * sx;
            const py = pixels[k][1] * sy;
            x0 = Math.min(x0, px);
            y0 = Math.min(y0, py);
            x1 = Math.max(x1, px);
            y1 = Math.max(y1, py);
          }
          if (visCount >= MIN_VISIBLE_FOR_HIT) {
            nextHitBoxes.push({
              id: b.id,
              x0,
              y0,
              x1,
              y1,
              area: Math.max(1, (x1 - x0) * (y1 - y0)),
            });
          }
        }
      }

      const nextCamera2DHits: CameraHitBox[] = [];
      for (let idx = 0; idx < cameraAnnotations.length; idx += 1) {
        const hit = computeCamera2DAnnotationHit(cameraAnnotations[idx], cssW, cssH);
        if (hit) nextCamera2DHits.push(hit);
      }

      const manual = manualDraftRef.current ?? manualBbox;
      const nextManualRect = manual
        ? {
            x0: manual.x * cssW,
            y0: manual.y * cssH,
            x1: (manual.x + manual.w) * cssW,
            y1: (manual.y + manual.h) * cssH,
          }
        : null;

      editHandleRef.current = nextEditHandle;
      hitBoxesRef.current = nextHitBoxes;
      camera2DHitsRef.current = nextCamera2DHits;
      manualRectRef.current = nextManualRect;
    },
    [
      applyLiveDraftToBox,
      boxes,
      calibration,
      cameraAnnotations,
      editableBox,
      effectiveLiveDraftPsrStore,
      highlightedIds,
      manualBbox,
      manualBboxMode,
      onCancelEditPsr,
      onEditPsr,
      seedMode,
    ],
  );

  const drawInteractiveAnd2DOverlays = useCallback(
    (
      ctx: CanvasRenderingContext2D,
      canvas: HTMLCanvasElement,
      cssW: number,
      cssH: number,
      sx: number,
      sy: number,
      skipCpu3dWireframes: boolean,
    ) => {
      const liveDraft = effectiveLiveDraftPsrStore?.get() ?? null;
      const effectiveEditableBox = editableBox ? applyLiveDraftToBox(editableBox, liveDraft) : null;
      let nextEditHandle: { x: number; y: number } | null = null;
      const nextHitBoxes: CameraHitBox[] = [];
      const nextCamera2DHits: CameraHitBox[] = [];
      let nextManualRect: ManualBboxDisplayRect | null = null;

      if (
        calibration &&
        effectiveEditableBox &&
        onEditPsr &&
        onCancelEditPsr &&
        !seedMode &&
        !manualBboxMode
      ) {
        const projected = projectPoints([effectiveEditableBox.center], calibration);
        const [u, v] = projected.pixels[0];
        const x = u * sx;
        const y = v * sy;
        if (
          projected.visible[0] &&
          Number.isFinite(x) &&
          Number.isFinite(y) &&
          x >= 0 &&
          x <= cssW &&
          y >= 0 &&
          y <= cssH
        ) {
          nextEditHandle = { x, y };
          const styles = getComputedStyle(canvas);
          const accent = styles.getPropertyValue("--sc-canvas-selection").trim() || "#3b82f6";
          const surface = styles.getPropertyValue("--sc-canvas-surface").trim() || "#ffffff";
          ctx.save();
          ctx.beginPath();
          ctx.arc(x, y, EDIT_HANDLE_RADIUS_PX + 2, 0, Math.PI * 2);
          ctx.fillStyle = surface;
          ctx.fill();
          ctx.beginPath();
          ctx.arc(x, y, EDIT_HANDLE_RADIUS_PX, 0, Math.PI * 2);
          ctx.fillStyle = accent;
          ctx.fill();
          ctx.lineWidth = 1.5;
          ctx.strokeStyle = surface;
          ctx.stroke();
          ctx.beginPath();
          ctx.arc(x, y, 1.75, 0, Math.PI * 2);
          ctx.fillStyle = surface;
          ctx.fill();
          ctx.restore();
        }
      }

      const projectionCalibration = calibration;
      const ordered = projectionCalibration
        ? [...boxes].sort(
            (a, b) => Number(highlightedIds.has(a.id)) - Number(highlightedIds.has(b.id)),
          )
        : [];

      for (const rawBox of ordered) {
        if (!projectionCalibration) break;
        const b = applyLiveDraftToBox(rawBox, liveDraft);
        const hl = highlightedIds.has(b.id);

        if (skipCpu3dWireframes) {
          const nearClipped = projectSingleBoxToCameraPixelsNearClipped(
            b,
            projectionCalibration,
            hl,
          );
          if (!nearClipped) continue;
          let x0 = Infinity;
          let y0 = Infinity;
          let x1 = -Infinity;
          let y1 = -Infinity;
          for (const seg of nearClipped.edges) {
            x0 = Math.min(x0, seg.u0 * sx, seg.u1 * sx);
            y0 = Math.min(y0, seg.v0 * sy, seg.v1 * sy);
            x1 = Math.max(x1, seg.u0 * sx, seg.u1 * sx);
            y1 = Math.max(y1, seg.v0 * sy, seg.v1 * sy);
          }
          if (hl && Number.isFinite(x0) && Number.isFinite(y0)) {
            ctx.fillStyle = hexToRgba(b.color, 0.14);
            ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
          }
          if (Number.isFinite(x0) && Number.isFinite(y0)) {
            nextHitBoxes.push({
              id: b.id,
              x0,
              y0,
              x1,
              y1,
              area: Math.max(1, (x1 - x0) * (y1 - y0)),
            });
          }
          continue;
        }

        const corners = psrToCorners(b.center, b.size, b.rotation);
        const { pixels, visible: vis } = projectPoints(corners, projectionCalibration);
        if (!vis.some(Boolean)) continue;

        const disp = pixels.map(([u, v]) => [u * sx, v * sy] as [number, number]);

        ctx.lineWidth = hl ? 2.2 : 1.25;
        ctx.strokeStyle = hexToRgba(b.color, hl ? 1 : 0.8);
        setCanvasDash(ctx, [4, 3]);
        ctx.beginPath();
        for (const [i, j] of BOX_EDGES) {
          if (!vis[i] || !vis[j]) continue;
          ctx.moveTo(disp[i][0], disp[i][1]);
          ctx.lineTo(disp[j][0], disp[j][1]);
        }
        ctx.stroke();

        ctx.lineWidth = hl ? 2.6 : 1.6;
        ctx.strokeStyle = hexToRgba(b.color, hl ? 1 : 0.9);
        ctx.beginPath();
        for (const [i, j] of BOX_FRONT_FACE_EDGES) {
          if (!vis[i] || !vis[j]) continue;
          ctx.moveTo(disp[i][0], disp[i][1]);
          ctx.lineTo(disp[j][0], disp[j][1]);
        }
        ctx.stroke();

        ctx.lineWidth = hl ? 1.5 : 1;
        ctx.strokeStyle = hexToRgba(b.color, hl ? 0.8 : 0.45);
        setCanvasDash(ctx, [2, 2]);
        ctx.beginPath();
        for (const [i, j] of BOX_FRONT_FACE_DIAGONALS) {
          if (!vis[i] || !vis[j]) continue;
          ctx.moveTo(disp[i][0], disp[i][1]);
          ctx.lineTo(disp[j][0], disp[j][1]);
        }
        ctx.stroke();
        setCanvasDash(ctx, []);

        let x0 = Infinity;
        let y0 = Infinity;
        let x1 = -Infinity;
        let y1 = -Infinity;
        let visCount = 0;
        for (let k = 0; k < disp.length; k++) {
          if (!vis[k]) continue;
          visCount++;
          x0 = Math.min(x0, disp[k][0]);
          y0 = Math.min(y0, disp[k][1]);
          x1 = Math.max(x1, disp[k][0]);
          y1 = Math.max(y1, disp[k][1]);
        }
        if (hl && visCount >= 2) {
          ctx.fillStyle = hexToRgba(b.color, 0.14);
          ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
        }
        if (visCount >= MIN_VISIBLE_FOR_HIT) {
          nextHitBoxes.push({
            id: b.id,
            x0,
            y0,
            x1,
            y1,
            area: Math.max(1, (x1 - x0) * (y1 - y0)),
          });
        }
      }

      if (cameraAnnotations.length > 0) {
        setCanvasDash(ctx, []);
        for (let idx = 0; idx < cameraAnnotations.length; idx += 1) {
          const ann = cameraAnnotations[idx];
          const hit = computeCamera2DAnnotationHit(ann, cssW, cssH);
          if (!hit) continue;
          const g = ann.geometry;
          const color = ann.track_id
            ? getTrackColor(ann.track_id, ann.class_name)
            : classColor(ann.class_name);
          const isSelected = selectedCameraAnnotationId === ann.id;
          ctx.strokeStyle = color;
          ctx.lineWidth = isSelected ? 2 : 1.5;

          if (g.type === "bbox") {
            const x = g.x * cssW;
            const y = g.y * cssH;
            const w = g.w * cssW;
            const h = g.h * cssH;
            if (isSelected) {
              ctx.fillStyle = hexToRgba(color, 0.16);
              ctx.fillRect(x, y, w, h);
            }
            if (typeof ctx.strokeRect === "function") {
              ctx.strokeRect(x, y, w, h);
            } else {
              ctx.beginPath();
              ctx.moveTo(x, y);
              ctx.lineTo(x + w, y);
              ctx.lineTo(x + w, y + h);
              ctx.lineTo(x, y + h);
              ctx.lineTo(x, y);
              ctx.stroke();
            }
            nextCamera2DHits.push(hit);
          } else if (g.type === "rotated_bbox") {
            const cx = g.cx * cssW;
            const cy = g.cy * cssH;
            const hw = (g.w * cssW) / 2;
            const hh = (g.h * cssH) / 2;
            const rad = (g.angle * Math.PI) / 180;
            const cos = Math.cos(rad);
            const sin = Math.sin(rad);
            const x0 = cx - hw * cos + hh * sin;
            const y0 = cy - hw * sin - hh * cos;
            const x1 = cx + hw * cos + hh * sin;
            const y1 = cy + hw * sin - hh * cos;
            const x2 = cx + hw * cos - hh * sin;
            const y2 = cy + hw * sin + hh * cos;
            const x3 = cx - hw * cos - hh * sin;
            const y3 = cy - hw * sin + hh * cos;
            ctx.beginPath();
            ctx.moveTo(x0, y0);
            ctx.lineTo(x1, y1);
            ctx.lineTo(x2, y2);
            ctx.lineTo(x3, y3);
            if (typeof ctx.closePath === "function") ctx.closePath();
            if (isSelected && typeof ctx.fill === "function") {
              ctx.fillStyle = hexToRgba(color, 0.16);
              ctx.fill();
            }
            ctx.stroke();
            nextCamera2DHits.push(hit);
          } else if (g.type === "polygon") {
            const pts = g.points;
            ctx.beginPath();
            for (let p = 0; p < pts.length; p += 1) {
              const px = pts[p][0] * cssW;
              const py = pts[p][1] * cssH;
              if (p === 0) ctx.moveTo(px, py);
              else ctx.lineTo(px, py);
            }
            if (typeof ctx.closePath === "function") ctx.closePath();
            if (g.holes) {
              for (let h = 0; h < g.holes.length; h += 1) {
                const hole = g.holes[h];
                if (hole.length < 2) continue;
                for (let p = 0; p < hole.length; p += 1) {
                  const px = hole[p][0] * cssW;
                  const py = hole[p][1] * cssH;
                  if (p === 0) ctx.moveTo(px, py);
                  else ctx.lineTo(px, py);
                }
                if (typeof ctx.closePath === "function") ctx.closePath();
              }
            }
            if (isSelected && typeof ctx.fill === "function") {
              ctx.fillStyle = hexToRgba(color, 0.16);
              ctx.fill("evenodd");
            }
            ctx.stroke();
            nextCamera2DHits.push(hit);
          } else if (g.type === "multi_polygon") {
            ctx.beginPath();
            for (let pi = 0; pi < g.polygons.length; pi += 1) {
              const poly = g.polygons[pi];
              if (poly.points.length < 2) continue;
              for (let p = 0; p < poly.points.length; p += 1) {
                const px = poly.points[p][0] * cssW;
                const py = poly.points[p][1] * cssH;
                if (p === 0) ctx.moveTo(px, py);
                else ctx.lineTo(px, py);
              }
              if (typeof ctx.closePath === "function") ctx.closePath();
              if (poly.holes) {
                for (let h = 0; h < poly.holes.length; h += 1) {
                  const hole = poly.holes[h];
                  if (hole.length < 2) continue;
                  for (let p = 0; p < hole.length; p += 1) {
                    const px = hole[p][0] * cssW;
                    const py = hole[p][1] * cssH;
                    if (p === 0) ctx.moveTo(px, py);
                    else ctx.lineTo(px, py);
                  }
                  if (typeof ctx.closePath === "function") ctx.closePath();
                }
              }
            }
            if (isSelected && typeof ctx.fill === "function") {
              ctx.fillStyle = hexToRgba(color, 0.16);
              ctx.fill("evenodd");
            }
            ctx.stroke();
            nextCamera2DHits.push(hit);
          } else if (g.type === "polyline") {
            const pts = g.points;
            ctx.beginPath();
            for (let p = 0; p < pts.length; p += 1) {
              const px = pts[p][0] * cssW;
              const py = pts[p][1] * cssH;
              if (p === 0) ctx.moveTo(px, py);
              else ctx.lineTo(px, py);
            }
            ctx.stroke();
            nextCamera2DHits.push(hit);
          } else if (g.type === "keypoint") {
            const radius = isSelected ? 3.5 : 2.5;
            ctx.fillStyle = color;
            for (let p = 0; p < g.points.length; p += 1) {
              const pt = g.points[p];
              if (pt.v <= 0) continue;
              const px = pt.x * cssW;
              const py = pt.y * cssH;
              ctx.beginPath();
              if (typeof ctx.arc === "function") {
                ctx.arc(px, py, radius, 0, Math.PI * 2);
                if (typeof ctx.fill === "function") ctx.fill();
                ctx.stroke();
              } else {
                ctx.fillRect(px - radius, py - radius, radius * 2, radius * 2);
              }
            }
            nextCamera2DHits.push(hit);
          }
        }
      }

      const seed = seedRectRef.current;
      if (seedMode && seed) {
        const accent =
          getComputedStyle(canvas).getPropertyValue("--sc-canvas-selection").trim() || "#3b82f6";
        const w = seed.x1 - seed.x0;
        const h = seed.y1 - seed.y0;
        ctx.save();
        ctx.globalAlpha = 0.12;
        ctx.fillStyle = accent;
        ctx.fillRect(seed.x0, seed.y0, w, h);
        ctx.globalAlpha = 1;
        ctx.strokeStyle = accent;
        ctx.lineWidth = 1.5;
        ctx.setLineDash([5, 3]);
        ctx.strokeRect(seed.x0, seed.y0, w, h);
        ctx.restore();
      }

      const manual = manualDraftRef.current ?? manualBbox;
      if (manual) {
        const rect = {
          x0: manual.x * cssW,
          y0: manual.y * cssH,
          x1: (manual.x + manual.w) * cssW,
          y1: (manual.y + manual.h) * cssH,
        };
        nextManualRect = rect;
        const styles = getComputedStyle(canvas);
        const color = manualBboxStale
          ? styles.getPropertyValue("--sc-warning").trim() || "#f59e0b"
          : styles.getPropertyValue("--sc-success").trim() || "#10b981";
        ctx.save();
        ctx.fillStyle = color;
        ctx.globalAlpha = 0.12;
        ctx.fillRect(rect.x0, rect.y0, rect.x1 - rect.x0, rect.y1 - rect.y0);
        ctx.globalAlpha = 1;
        ctx.strokeStyle = color;
        ctx.lineWidth = 2;
        if (manualBboxStale) ctx.setLineDash([7, 4]);
        ctx.strokeRect(rect.x0, rect.y0, rect.x1 - rect.x0, rect.y1 - rect.y0);
        ctx.setLineDash([]);
        if (manualBboxMode) {
          const handles = manualHandlePoints(rect);
          ctx.fillStyle = color;
          for (const point of Object.values(handles)) {
            ctx.fillRect(
              point.x - MANUAL_HANDLE_SIZE_PX / 2,
              point.y - MANUAL_HANDLE_SIZE_PX / 2,
              MANUAL_HANDLE_SIZE_PX,
              MANUAL_HANDLE_SIZE_PX,
            );
          }
        }
        ctx.restore();
      }

      editHandleRef.current = nextEditHandle;
      hitBoxesRef.current = nextHitBoxes;
      camera2DHitsRef.current = nextCamera2DHits;
      manualRectRef.current = nextManualRect;
    },
    [
      applyLiveDraftToBox,
      boxes,
      calibration,
      cameraAnnotations,
      editableBox,
      effectiveLiveDraftPsrStore,
      highlightedIds,
      manualBbox,
      manualBboxMode,
      manualBboxStale,
      onCancelEditPsr,
      onEditPsr,
      seedMode,
      selectedCameraAnnotationId,
    ],
  );

  const draw = useCallback(() => {
    if (!visible || !imageReady || isLagging) return;
    const surface = bitmapCanvasSupported ? photoCanvasRef.current : imgRef.current;
    const canvas = canvasRef.current;
    if (!surface || !canvas) return;
    const cssW = surface.clientWidth;
    const cssH = surface.clientHeight;
    const natW = bitmapCanvasSupported
      ? (effectiveNatSize?.w ?? 0)
      : (imgRef.current?.naturalWidth ?? 0);
    const natH = bitmapCanvasSupported
      ? (effectiveNatSize?.h ?? 0)
      : (imgRef.current?.naturalHeight ?? 0);
    if (!cssW || !cssH || !natW || !natH) {
      hitBoxesRef.current = [];
      camera2DHitsRef.current = [];
      editHandleRef.current = null;
      manualRectRef.current = null;
      return;
    }

    const dpr = window.devicePixelRatio || 1;
    const sx = cssW / natW;
    const sy = cssH / natH;

    if (wantsGpuThumbnailProjection && calibration) {
      const projector = getSharedCameraThumbnailProjector();
      if (gpuThumbnailState === "ready" && projector.isReady()) {
        syncInteractiveHitTables(cssW, cssH, sx, sy, true);
        projector.enqueue(thumbnailKey, {
          targetCanvas: canvas,
          cssWidth: cssW,
          cssHeight: cssH,
          dpr,
          imageWidth: natW,
          imageHeight: natH,
          calibration,
          boxes,
          highlightedIds,
          showBoxes: boxes.length > 0,
          liveDraft: effectiveLiveDraftPsrStore?.get() ?? null,
          sharedPointSnapshot: effectiveSharedPointSnapshot,
          pointDensity,
          pointSizeCssPx: expanded ? 2 : 1.5,
          onAfterBlit: (ctx) => {
            drawInteractiveAnd2DOverlays(ctx, canvas, cssW, cssH, sx, sy, true);
          },
        });
        return;
      }
      if (gpuThumbnailState === "probing") {
        return;
      }
    }

    const backingW = Math.round(cssW * dpr);
    const backingH = Math.round(cssH * dpr);
    if (canvas.width !== backingW || canvas.height !== backingH) {
      canvas.width = backingW;
      canvas.height = backingH;
      canvas.style.width = `${cssW}px`;
      canvas.style.height = `${cssH}px`;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);

    if (calibration && showDepth && raster && isFinite(raster.minDepth)) {
      const span = raster.maxDepth - raster.minDepth || 1;
      const cellsN = raster.cols * raster.rows;
      for (let c = 0; c < cellsN; c++) {
        const d = raster.depth[c];
        if (!isFinite(d)) continue;
        const t = (d - raster.minDepth) / span;
        ctx.fillStyle = `hsl(${240 * t}, 90%, 55%)`;
        ctx.fillRect(raster.u[c] * sx - 1, raster.v[c] * sy - 1, 2, 2);
      }
    } else if (calibration && pointDensity > 0) {
      const pointPositions = getPointPositions?.();
      if (pointPositions && pointPositions.length >= 3) {
        const totalPts = Math.floor(pointPositions.length / 3);
        const maxOverlayPts = 10_000;
        const densityFactor = Math.min(1, Math.max(0.05, pointDensity / 100));
        const desiredPts = Math.min(
          maxOverlayPts,
          Math.max(1, Math.round(totalPts * densityFactor)),
        );
        const step = Math.max(1, Math.floor(totalPts / desiredPts));
        const { extrinsic, intrinsic, rect } = calibration;
        const e0 = extrinsic[0],
          e1 = extrinsic[1],
          e2 = extrinsic[2],
          e3 = extrinsic[3],
          e4 = extrinsic[4],
          e5 = extrinsic[5],
          e6 = extrinsic[6],
          e7 = extrinsic[7],
          e8 = extrinsic[8],
          e9 = extrinsic[9],
          e10 = extrinsic[10],
          e11 = extrinsic[11];
        const k0 = intrinsic[0],
          k1 = intrinsic[1],
          k2 = intrinsic[2],
          k3 = intrinsic[3],
          k4 = intrinsic[4],
          k5 = intrinsic[5],
          k6 = intrinsic[6],
          k7 = intrinsic[7],
          k8 = intrinsic[8];
        const dotSize = expanded ? 2 : 1.5;
        for (let i = 0; i < totalPts; i += step) {
          const i3 = i * 3;
          const x = pointPositions[i3];
          const y = pointPositions[i3 + 1];
          const z = pointPositions[i3 + 2];
          let cx = e0 * x + e1 * y + e2 * z + e3;
          let cy = e4 * x + e5 * y + e6 * z + e7;
          let cz = e8 * x + e9 * y + e10 * z + e11;
          if (rect) {
            const rx = rect[0] * cx + rect[1] * cy + rect[2] * cz + rect[3];
            const ry = rect[4] * cx + rect[5] * cy + rect[6] * cz + rect[7];
            const rz = rect[8] * cx + rect[9] * cy + rect[10] * cz + rect[11];
            cx = rx;
            cy = ry;
            cz = rz;
          }
          const w = k6 * cx + k7 * cy + k8 * cz;
          if (w <= 0.2) continue;
          const u = ((k0 * cx + k1 * cy + k2 * cz) / w) * sx;
          const v = ((k3 * cx + k4 * cy + k5 * cz) / w) * sy;
          if (u < 0 || u > cssW || v < 0 || v > cssH) continue;
          const t = Math.min(1, w / 50);
          ctx.fillStyle = `hsl(${220 * (1 - t)}, 90%, 56%)`;
          ctx.fillRect(u, v, dotSize, dotSize);
        }
      }
    }

    drawInteractiveAnd2DOverlays(ctx, canvas, cssW, cssH, sx, sy, false);
  }, [
    visible,
    imageReady,
    isLagging,
    bitmapCanvasSupported,
    effectiveNatSize?.w,
    effectiveNatSize?.h,
    wantsGpuThumbnailProjection,
    gpuThumbnailState,
    calibration,
    thumbnailKey,
    boxes,
    highlightedIds,
    effectiveLiveDraftPsrStore,
    effectiveSharedPointSnapshot,
    pointDensity,
    expanded,
    showDepth,
    raster,
    getPointPositions,
    syncInteractiveHitTables,
    drawInteractiveAnd2DOverlays,
  ]);

  const drawRef = useRef(draw);
  drawRef.current = draw;

  useEffect(() => {
    if (!effectiveLiveDraftPsrStore || !visible) return;
    return effectiveLiveDraftPsrStore.subscribe(() => {
      drawRef.current();
    });
  }, [effectiveLiveDraftPsrStore, visible]);

  useLayoutEffect(() => {
    draw();
  }, [draw]);

  useEffect(() => {
    if (!interactionDisabled) return;
    seedStartRef.current = null;
    seedRectRef.current = null;
    manualDragRef.current = null;
    manualDraftRef.current = null;
    draw();
  }, [draw, interactionDisabled]);

  useEffect(() => {
    manualDragRef.current = null;
    manualDraftRef.current = null;
    draw();
  }, [draw, manualBboxMode, name]);

  useEffect(() => {
    const surface = bitmapCanvasSupported ? photoCanvasRef.current : imgRef.current;
    if (!surface || !visible) return;
    const ro = new ResizeObserver(() => draw());
    ro.observe(surface);
    return () => ro.disconnect();
  }, [bitmapCanvasSupported, draw, visible]);

  const handleImgLoad = useCallback(() => {
    const img = imgRef.current;
    if (img?.naturalWidth) {
      setFailedImageUrl(null);
      setLoadedImageUrl(displayUrl ?? null);
      setNatSize({ w: img.naturalWidth, h: img.naturalHeight });
    }
    draw();
  }, [draw, displayUrl]);

  const localXY = useCallback((e: React.MouseEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }, []);

  const naturalPixel = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>): [number, number] | null => {
      const surface = bitmapCanvasSupported ? photoCanvasRef.current : imgRef.current;
      const natW = bitmapCanvasSupported
        ? (effectiveNatSize?.w ?? 0)
        : (imgRef.current?.naturalWidth ?? 0);
      const natH = bitmapCanvasSupported
        ? (effectiveNatSize?.h ?? 0)
        : (imgRef.current?.naturalHeight ?? 0);
      if (!surface || !natW || !natH || !surface.clientWidth || !surface.clientHeight) {
        return null;
      }
      const { x, y } = localXY(e);
      return [(x / surface.clientWidth) * natW, (y / surface.clientHeight) * natH];
    },
    [bitmapCanvasSupported, effectiveNatSize?.h, effectiveNatSize?.w, localXY],
  );

  const releasePointer = useCallback((canvas: HTMLCanvasElement, pointerId: number) => {
    if (canvas.hasPointerCapture?.(pointerId)) canvas.releasePointerCapture(pointerId);
    canvas.style.removeProperty("cursor");
  }, []);

  const cancelCameraEdit = useCallback(
    (canvas: HTMLCanvasElement | null) => {
      const drag = editDragRef.current;
      if (!drag) return;
      editDragRef.current = null;
      suppressClickRef.current = false;
      if (canvas) releasePointer(canvas, drag.pointerId);
      onCancelEditPsr?.(drag.boxId, drag.original);
    },
    [onCancelEditPsr, releasePointer],
  );

  const cancelManualEdit = useCallback(
    (canvas: HTMLCanvasElement | null) => {
      const drag = manualDragRef.current;
      if (!drag) return;
      manualDragRef.current = null;
      manualDraftRef.current = null;
      suppressClickRef.current = false;
      if (canvas) releasePointer(canvas, drag.pointerId);
      draw();
    },
    [draw, releasePointer],
  );

  useEffect(() => {
    const drag = editDragRef.current;
    if (
      drag &&
      (drag.boxId !== editableBox?.id ||
        drag.cameraName !== name ||
        drag.calibration !== calibration)
    ) {
      cancelCameraEdit(canvasRef.current);
    }
  }, [calibration, cancelCameraEdit, editableBox?.id, name]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || (!editDragRef.current && !manualDragRef.current)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (manualDragRef.current) cancelManualEdit(canvasRef.current);
      else cancelCameraEdit(canvasRef.current);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [cancelCameraEdit, cancelManualEdit]);

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      if (interactionDisabled) return;
      const manualDrag = manualDragRef.current;
      if (manualBboxMode && manualDrag && manualDrag.pointerId === e.pointerId) {
        const point = localXY(e);
        const width = e.currentTarget.clientWidth;
        const height = e.currentTarget.clientHeight;
        const dx = (point.x - manualDrag.start.x) / width;
        const dy = (point.y - manualDrag.start.y) / height;
        let next: NormalizedCameraBbox | null = null;
        if (manualDrag.kind === "create") {
          next = normalizedBboxFromPoints(manualDrag.start, point, width, height);
        } else if (manualDrag.kind === "move" && manualDrag.original) {
          next = moveManualBbox(manualDrag.original, dx, dy);
        } else if (manualDrag.handle && manualDrag.original) {
          next = resizeManualBbox(manualDrag.original, manualDrag.handle, dx, dy);
        }
        manualDrag.latest = next;
        manualDrag.moved ||=
          Math.hypot(point.x - manualDrag.start.x, point.y - manualDrag.start.y) >=
          MIN_SEED_DRAG_PX;
        manualDraftRef.current = next;
        draw();
        return;
      }
      if (seedMode) {
        if (!seedStartRef.current) return;
        const { x, y } = localXY(e);
        const s = seedStartRef.current;
        seedRectRef.current = normalizeRect(s.x, s.y, x, y);
        draw();
        return;
      }
      const drag = editDragRef.current;
      if (drag && drag.pointerId === e.pointerId && calibration && onEditPsr) {
        const bounds = e.currentTarget.getBoundingClientRect();
        if (
          e.clientX < bounds.left ||
          e.clientX > bounds.right ||
          e.clientY < bounds.top ||
          e.clientY > bounds.bottom
        ) {
          cancelCameraEdit(e.currentTarget);
          return;
        }
        const pixel = naturalPixel(e);
        if (!pixel) return;
        const center = unprojectPixelAtDepth(
          [pixel[0] + drag.pixelOffset[0], pixel[1] + drag.pixelOffset[1]],
          drag.depth,
          calibration,
        );
        if (!center) {
          if (!drag.errorShown) {
            drag.errorShown = true;
            onEditError?.();
          }
          return;
        }
        const { x, y } = localXY(e);
        const next: Psr = {
          center,
          size: [...drag.original.size],
          rotation: [...drag.original.rotation],
        };
        drag.latest = next;
        drag.moved ||= Math.hypot(x - drag.start.x, y - drag.start.y) >= EDIT_DRAG_THRESHOLD_PX;
        if (drag.moved) onEditPsr(next, false);
        return;
      }

      if (manualBboxMode) {
        const point = localXY(e);
        const rect = manualRectRef.current;
        if (!rect) e.currentTarget.style.cursor = "crosshair";
        else if (hitManualHandle(rect, point)) e.currentTarget.style.cursor = "nwse-resize";
        else if (
          point.x >= rect.x0 &&
          point.x <= rect.x1 &&
          point.y >= rect.y0 &&
          point.y <= rect.y1
        )
          e.currentTarget.style.cursor = "move";
        else e.currentTarget.style.cursor = "default";
        return;
      }
      const handle = editHandleRef.current;
      if (handle) {
        const { x, y } = localXY(e);
        e.currentTarget.style.cursor =
          Math.hypot(x - handle.x, y - handle.y) <= EDIT_HANDLE_HIT_RADIUS_PX ? "grab" : "pointer";
      }
      if (!showDepth || !raster) return;
      const rect = e.currentTarget.getBoundingClientRect();
      const u = ((e.clientX - rect.left) / rect.width) * raster.width;
      const v = ((e.clientY - rect.top) / rect.height) * raster.height;
      setHover(sampleDepth(raster, u, v));
    },
    [
      seedMode,
      manualBboxMode,
      calibration,
      onEditPsr,
      cancelCameraEdit,
      naturalPixel,
      localXY,
      onEditError,
      draw,
      showDepth,
      raster,
      interactionDisabled,
    ],
  );

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      if (e.button !== 0 || editDragRef.current || manualDragRef.current) return;
      if (interactionDisabled) {
        e.preventDefault();
        return;
      }
      if (seedMode) {
        if (!calibration) return;
        seedStartRef.current = localXY(e);
        seedRectRef.current = null;
        return;
      }
      if (manualBboxMode && onManualBboxCommit) {
        const point = localXY(e);
        const rect = manualRectRef.current;
        let kind: ManualBboxDrag["kind"] = "create";
        let handle: ManualHandle | undefined;
        if (rect && manualBbox) {
          handle = hitManualHandle(rect, point) ?? undefined;
          if (handle) kind = "resize";
          else if (
            point.x >= rect.x0 &&
            point.x <= rect.x1 &&
            point.y >= rect.y0 &&
            point.y <= rect.y1
          )
            kind = "move";
          else return;
        }
        manualDragRef.current = {
          pointerId: e.pointerId,
          kind,
          handle,
          start: point,
          original: manualBbox,
          latest: manualBbox,
          moved: false,
        };
        e.currentTarget.setPointerCapture(e.pointerId);
        e.currentTarget.style.cursor = kind === "move" ? "grabbing" : "crosshair";
        e.preventDefault();
        return;
      }
      if (!editableBox || !calibration || !onEditPsr || !onCancelEditPsr) return;
      const handle = editHandleRef.current;
      if (!handle) return;
      const local = localXY(e);
      if (Math.hypot(local.x - handle.x, local.y - handle.y) > EDIT_HANDLE_HIT_RADIUS_PX) return;

      const projected = projectPoints([editableBox.center], calibration);
      const depth = projected.depths[0];
      const pixel = naturalPixel(e);
      if (
        !projected.visible[0] ||
        !pixel ||
        !unprojectPixelAtDepth(projected.pixels[0], depth, calibration)
      ) {
        onEditError?.();
        return;
      }

      const original: Psr = {
        center: [...editableBox.center],
        size: [...editableBox.size],
        rotation: [...editableBox.rotation],
      };
      editDragRef.current = {
        pointerId: e.pointerId,
        boxId: editableBox.id,
        cameraName: name,
        calibration,
        depth,
        pixelOffset: [projected.pixels[0][0] - pixel[0], projected.pixels[0][1] - pixel[1]],
        start: local,
        original,
        latest: original,
        moved: false,
        errorShown: false,
      };
      e.currentTarget.setPointerCapture(e.pointerId);
      e.currentTarget.style.cursor = "grabbing";
      e.preventDefault();
    },
    [
      seedMode,
      manualBboxMode,
      manualBbox,
      onManualBboxCommit,
      calibration,
      editableBox,
      onEditPsr,
      onCancelEditPsr,
      localXY,
      naturalPixel,
      onEditError,
      name,
      interactionDisabled,
    ],
  );

  const handlePointerUp = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      if (interactionDisabled) {
        const hadSeedPreview = Boolean(seedStartRef.current || seedRectRef.current);
        seedStartRef.current = null;
        seedRectRef.current = null;
        if (hadSeedPreview) draw();
        return;
      }
      const manualDrag = manualDragRef.current;
      if (manualBboxMode && manualDrag && manualDrag.pointerId === e.pointerId) {
        manualDragRef.current = null;
        releasePointer(e.currentTarget, e.pointerId);
        suppressClickRef.current = manualDrag.moved;
        const next = manualDrag.latest;
        manualDraftRef.current = null;
        if (manualDrag.moved && next) onManualBboxCommit?.(next);
        draw();
        return;
      }
      const drag = editDragRef.current;
      if (!seedMode && drag && drag.pointerId === e.pointerId) {
        editDragRef.current = null;
        releasePointer(e.currentTarget, e.pointerId);
        suppressClickRef.current = drag.moved;
        if (drag.moved) onEditPsr?.(drag.latest, true);
        return;
      }

      const start = seedStartRef.current;
      const hadSeedPreview = Boolean(start || seedRectRef.current);
      seedStartRef.current = null;
      seedRectRef.current = null;
      if (!seedMode || !start || !calibration || !onSeedBox) {
        if (hadSeedPreview) draw();
        return;
      }
      const { x, y } = localXY(e);
      draw();
      if (Math.hypot(x - start.x, y - start.y) < MIN_SEED_DRAG_PX) {
        return;
      }
      const surface = bitmapCanvasSupported ? photoCanvasRef.current : imgRef.current;
      const natW = bitmapCanvasSupported
        ? (effectiveNatSize?.w ?? 0)
        : (imgRef.current?.naturalWidth ?? 0);
      const natH = bitmapCanvasSupported
        ? (effectiveNatSize?.h ?? 0)
        : (imgRef.current?.naturalHeight ?? 0);
      if (!surface || !natW || !natH || !surface.clientWidth || !surface.clientHeight) return;
      const sx = surface.clientWidth / natW;
      const sy = surface.clientHeight / natH;
      const rect = normalizeRect(start.x / sx, start.y / sy, x / sx, y / sy);
      onSeedBox(rect, calibration);
    },
    [
      seedMode,
      manualBboxMode,
      calibration,
      onSeedBox,
      onEditPsr,
      onManualBboxCommit,
      releasePointer,
      localXY,
      draw,
      interactionDisabled,
      bitmapCanvasSupported,
      effectiveNatSize?.w,
      effectiveNatSize?.h,
    ],
  );

  const handlePointerLeave = useCallback(() => {
    setHover(null);
    if (manualDragRef.current) return;
    if (editDragRef.current) {
      cancelCameraEdit(canvasRef.current);
      return;
    }
    canvasRef.current?.style.removeProperty("cursor");
    if (seedStartRef.current || seedRectRef.current) {
      seedStartRef.current = null;
      seedRectRef.current = null;
      draw();
    }
  }, [cancelCameraEdit, draw]);

  const handleClick = useCallback(
    (e: React.MouseEvent<HTMLCanvasElement>) => {
      if (interactionDisabled) return;
      if (suppressClickRef.current) {
        suppressClickRef.current = false;
        return;
      }
      if (seedMode || manualBboxMode) return;
      const canvas = canvasRef.current;
      if (!canvas) return;
      const rect = canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      if (role && onOpenCamera2D) {
        let hit2DId: string | null = null;
        let hit2DArea = Infinity;
        for (const hb of camera2DHitsRef.current) {
          if (x >= hb.x0 && x <= hb.x1 && y >= hb.y0 && y <= hb.y1 && hb.area < hit2DArea) {
            hit2DArea = hb.area;
            hit2DId = hb.id;
          }
        }
        if (hit2DId) {
          onOpenCamera2D(role, hit2DId);
          return;
        }
      }
      let hitId: string | null = null;
      let hitArea = Infinity;
      for (const hb of hitBoxesRef.current) {
        if (x >= hb.x0 && x <= hb.x1 && y >= hb.y0 && y <= hb.y1 && hb.area < hitArea) {
          hitArea = hb.area;
          hitId = hb.id;
        }
      }
      if (hitId) onSelectBox(hitId, { shift: e.shiftKey });
    },
    [interactionDisabled, manualBboxMode, onOpenCamera2D, role, seedMode, onSelectBox],
  );

  const [claheReady, setClaheReady] = useState(false);

  useEffect(() => {
    if (!enhanceContrast || !imageReady || !visible) {
      setClaheReady(false);
    }
  }, [enhanceContrast, imageReady, visible]);

  const sourceNatW =
    effectiveNatSize?.w ??
    (bitmapCanvasSupported ? activeBitmap?.width : imgRef.current?.naturalWidth) ??
    0;
  const sourceNatH =
    effectiveNatSize?.h ??
    (bitmapCanvasSupported ? activeBitmap?.height : imgRef.current?.naturalHeight) ??
    0;
  const gpuTargetW = sourceNatW > 0 ? Math.min(sourceNatW, expanded ? 1280 : 480) : 0;
  const gpuTargetH =
    gpuTargetW > 0 && sourceNatH > 0
      ? Math.max(1, Math.round((gpuTargetW * sourceNatH) / sourceNatW))
      : 0;

  const mediaClassName = `${CAMERA_IMG} ${
    fitToPanel
      ? "h-auto w-full object-contain"
      : expanded
        ? CAMERA_IMG_EXPANDED
        : CAMERA_IMG_THUMBNAIL
  } ${enhanceContrast && !claheReady ? "contrast-125 brightness-110 saturate-110" : ""} ${imageReady && !(enhanceContrast && claheReady) ? "" : "opacity-0"}`;

  return (
    <figure
      className={`${CAMERA_ITEM} ${fitToPanel ? "min-w-0 w-full" : expanded ? CAMERA_ITEM_EXPANDED : ""}`}
      data-camera-panel-role={role}
      data-camera-visible={visible ? "true" : "false"}
      data-camera-content-id={displayedContentId ?? ""}
      data-camera-frame-index={displayedFrameIndex ?? ""}
      data-camera-ready={imageReady ? "true" : "false"}
      data-camera-lagging={isLagging ? "true" : "false"}
      data-gpu-thumbnail-projection={
        wantsGpuThumbnailProjection && gpuThumbnailState === "ready" ? "webgpu" : "canvas2d"
      }
    >
      <div
        className={`${CAMERA_VIEW} ${!imageReady && !expanded ? "min-h-24" : ""} ${fitToPanel ? "w-full" : expanded ? CAMERA_VIEW_EXPANDED : CAMERA_VIEW_THUMBNAIL}`}
      >
        {bitmapCanvasSupported ? (
          <canvas
            ref={photoCanvasRef}
            role="img"
            aria-label={name}
            data-camera-photo-canvas=""
            className={mediaClassName}
          />
        ) : (
          <img
            ref={imgRef}
            src={displayUrl}
            alt={name}
            className={mediaClassName}
            loading="eager"
            decoding="async"
            onLoad={handleImgLoad}
            onError={() => setFailedImageUrl(displayUrl ?? null)}
          />
        )}
        {enhanceContrast && (
          <LazyMediaGpuUnderlay
            enabled={imageReady && visible && gpuTargetW > 0 && gpuTargetH > 0}
            forceWebGl2Fallback={!unifiedGpuEnabled}
            gpuDomain="3d-multimodal"
            sourceIdentity={`${role ?? name}::${displayedSourceUrl ?? ""}`}
            canvasWidth={gpuTargetW}
            canvasHeight={gpuTargetH}
            panX={0}
            panY={0}
            scale={1}
            baseImage={bitmapCanvasSupported ? (activeBitmap ?? null) : imgRef.current}
            imageWidth={gpuTargetW}
            imageHeight={gpuTargetH}
            imageSmoothingEnabled={true}
            mediaEnhance={CAMERA_CLAHE_ENHANCE_PARAMS}
            dprOverride={1}
            className={`pointer-events-none absolute inset-0 size-full ${
              fitToPanel || expanded ? "object-contain" : "object-cover"
            } ${claheReady && imageReady ? "" : "opacity-0"}`}
            onPresentingChange={setClaheReady}
          />
        )}
        {!imageReady && (imageFailed || showLoadingBadge) && (
          <span className={CAMERA_LOADING} role="status">
            {imageFailed ? (imageUrl ? "相机图像加载失败" : "当前帧无图像") : "加载相机…"}
          </span>
        )}
        {showLagBadge && (
          <span
            className="pointer-events-none absolute top-1 left-1 rounded bg-background/85 px-1.5 py-0.5 font-mono text-xs text-foreground shadow-sm"
            data-testid="camera-lag-badge"
          >
            #{displayedFrameIndex}
          </span>
        )}
        <canvas
          ref={canvasRef}
          className={[
            CAMERA_CANVAS,
            (!imageReady || !visible) && "pointer-events-none opacity-0",
            isLagging && "pointer-events-none",
            (seedMode || manualBboxMode) && CAMERA_CANVAS_SEED,
            interactionDisabled && CAMERA_CANVAS_BLOCKED,
          ]
            .filter(Boolean)
            .join(" ")}
          aria-label={`${name} 相机投影${
            manualBboxMode
              ? manualBbox
                ? "，拖动框体或手柄编辑 2D 成员"
                : "，拖动创建 2D 成员"
              : editableBox
                ? "，拖动中心手柄微调 3D 框"
                : ""
          }`}
          aria-disabled={interactionDisabled || undefined}
          onClick={handleClick}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerLeave}
          onPointerLeave={handlePointerLeave}
          onLostPointerCapture={() => cancelCameraEdit(canvasRef.current)}
        />
      </div>
      <figcaption className={CAMERA_FIGCAPTION}>
        {name}
        {bestForSelected && " · 正对"}
        {calibration ? "" : " · 无标定"}
        {seedMode && calibration && (interactionDisabled ? " · 正在保存" : " · 拖框种 3D 框")}
        {manualBbox && ` · 2D 人工框${manualBboxStale ? "（标定已变更）" : ""}`}
        {manualBboxMode &&
          (interactionDisabled ? " · 正在保存" : manualBbox ? " · 可移动/缩放" : " · 拖框创建")}
        {showDepth && !seedMode && hover && ` · ${hover.depth.toFixed(1)}m`}
      </figcaption>
    </figure>
  );
});

export default CameraProjectionView;
