import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { SensorCalibration } from "@/types";
import type { ImageTileScheduler } from "../stage/imageTileScheduler";
import type { LiveDraftPsrStore } from "../stages/three-d/liveDraftPsrStore";
import type { SceneBox } from "../stages/three-d/PointCloudScene";
import {
  needsPixelEnhancementPass,
  type MediaEnhanceFullParams,
  type MediaRasterFrame,
} from "../stage/shared/mediaImageEnhancer";
import { MediaEnhancementUnavailable } from "./MediaEnhancementUnavailable";
import { Camera3DProjectionGpuPass } from "./Camera3DProjectionGpuPass";
import { WebGpuClaheSurfaceRenderer } from "./clahePipeline";
import {
  FramePresentationController,
  type ConfirmedPickSummary,
} from "./framePresentationProtocol";
import { GpuR32UintPicker } from "./gpuPicker";
import {
  IncrementalBitMaskPacker,
  type BitMaskScenePackInput,
  type PackedBitMaskSceneBuffers,
} from "./maskBitTileShader";
import { getWorkbenchGpuRuntime, type WorkbenchGpuReadySession } from "./runtime";
import {
  isSoftwareAdapter,
  type GpuMediaImageSource,
  type GpuTileDrawEntry,
  type GpuViewportTransform,
  type WorkbenchGpuBackendKind,
  type WorkbenchGpuDomain,
} from "./schemas";
import type { SharedPointPositionSnapshot } from "./sharedPointPositionBuffer";
import type {
  GpuDeclutteredLabelViewportQuery,
  GpuStagePickController,
} from "./unifiedGpuExperiment";
import { VectorMaskGpuPass } from "./VectorMaskGpuPass";
import {
  IncrementalVectorScenePacker,
  selectDeclutteredLabels,
  type PackedVectorSceneBuffers,
  type VectorScenePackInput,
} from "./vectorPacker";
import {
  WorkbenchRenderWorkerClient,
  type WorkbenchRenderWorkerFactory,
} from "./workbenchRenderWorkerClient";
import {
  canUseWorkbenchRenderWorker,
  type SerializableWorkerTileEntry,
} from "./workbenchRenderWorkerProtocol";
import { WebGl2ClaheFallbackRenderer } from "./webgl2ClaheFallback";

export type MediaGpuVectorSceneInput = Omit<
  VectorScenePackInput,
  "startingDrawRank" | "startingPickId"
>;
export type MediaGpuMaskSceneInput = Omit<
  BitMaskScenePackInput,
  "startingDrawRank" | "startingPickId"
>;

export interface MediaGpuCamera3DProjectionInput {
  readonly calibration: SensorCalibration;
  readonly boxes: readonly SceneBox[];
  readonly highlightedIds: ReadonlySet<string>;
  readonly showBoxes: boolean;
  readonly sharedPointSnapshot: SharedPointPositionSnapshot | null;
  readonly pointDensity: number;
  readonly liveDraftPsrStore?: LiveDraftPsrStore | null;
}

export interface MediaGpuUnderlayProps {
  readonly sourceIdentity: string;
  readonly canvasWidth: number;
  readonly canvasHeight: number;
  readonly panX: number;
  readonly panY: number;
  readonly scale: number;
  readonly baseImage: GpuMediaImageSource | null;
  readonly rasterFrame?: Extract<MediaRasterFrame, { kind: "scalar16" | "multiband" }> | null;
  readonly imageWidth: number;
  readonly imageHeight: number;
  readonly scheduler?: ImageTileScheduler | null;
  readonly tileRevision?: number;
  readonly imageSmoothingEnabled: boolean;
  readonly mediaEnhance: MediaEnhanceFullParams;
  readonly vectorSceneInput?: MediaGpuVectorSceneInput | null;
  readonly maskSceneInput?: MediaGpuMaskSceneInput | null;
  readonly camera3dProjectionInput?: MediaGpuCamera3DProjectionInput | null;
  readonly className?: string;
  readonly dprOverride?: number;
  readonly forceWebGl2Fallback?: boolean;
  readonly gpuDomain?: WorkbenchGpuDomain;
  readonly renderWorkerFactory?: WorkbenchRenderWorkerFactory;
  readonly onPresentingChange?: (presenting: boolean, backend: WorkbenchGpuBackendKind) => void;
  readonly onPickControllerChange?: (controller: GpuStagePickController | null) => void;
  readonly onVectorBackendChange?: (status: "initializing" | "active" | "fallback") => void;
  readonly onCamera3DProjectionBackendChange?: (
    status: "initializing" | "active" | "fallback",
  ) => void;
}

type ActiveCanvasMode =
  | { readonly kind: "probing" }
  | { readonly kind: "webgpu"; readonly session: WorkbenchGpuReadySession }
  | { readonly kind: "webgpu-worker"; readonly workerEpoch: number }
  | { readonly kind: "webgl2"; readonly generation: number }
  | { readonly kind: "disabled" };

interface MediaCanvasSurfaceState {
  readonly mode: ActiveCanvasMode;
  readonly canvasKey: number;
}

function isSameActiveCanvasMode(left: ActiveCanvasMode, right: ActiveCanvasMode): boolean {
  if (left.kind !== right.kind) return false;
  if (left.kind === "webgpu" && right.kind === "webgpu") {
    return left.session.generation === right.session.generation;
  }
  if (left.kind === "webgpu-worker" && right.kind === "webgpu-worker") {
    return left.workerEpoch === right.workerEpoch;
  }
  if (left.kind === "webgl2" && right.kind === "webgl2") {
    return left.generation === right.generation;
  }
  return true;
}

function transitionMediaSurfaceState(
  prev: MediaCanvasSurfaceState,
  nextMode: ActiveCanvasMode,
  forceCanvasRebuild = false,
): MediaCanvasSurfaceState {
  if (!forceCanvasRebuild && isSameActiveCanvasMode(prev.mode, nextMode)) {
    return prev;
  }
  const mountsCanvas =
    nextMode.kind === "webgpu" || nextMode.kind === "webgpu-worker" || nextMode.kind === "webgl2";
  const nextCanvasKey = mountsCanvas ? prev.canvasKey + 1 : prev.canvasKey;
  return { mode: nextMode, canvasKey: nextCanvasKey };
}

function modeIdentityKey(mode: ActiveCanvasMode): string {
  if (mode.kind === "webgpu") return `webgpu:${mode.session.generation}`;
  if (mode.kind === "webgpu-worker") return `webgpu-worker:${mode.workerEpoch}`;
  if (mode.kind === "webgl2") return `webgl2:${mode.generation}`;
  return mode.kind;
}

async function cloneImageSourceToTransferableBitmap(
  source: GpuMediaImageSource | null,
): Promise<ImageBitmap | null> {
  if (!source) return null;
  if (typeof globalThis.createImageBitmap !== "function") return null;
  try {
    return await globalThis.createImageBitmap(source as ImageBitmapSource);
  } catch {
    return null;
  }
}

async function cloneTilesToTransferableEntries(
  tiles: readonly GpuTileDrawEntry[],
): Promise<SerializableWorkerTileEntry[]> {
  if (tiles.length === 0 || typeof globalThis.createImageBitmap !== "function") return [];
  const cloned: SerializableWorkerTileEntry[] = [];
  for (const tile of tiles) {
    try {
      const bitmap = await globalThis.createImageBitmap(tile.image as ImageBitmapSource);
      cloned.push({
        key: tile.key,
        image: bitmap,
        decodedWidth: tile.decodedWidth,
        decodedHeight: tile.decodedHeight,
        crop: tile.crop,
        world: tile.world,
      });
    } catch {
      continue;
    }
  }
  return cloned;
}

const EMPTY_TILES: readonly GpuTileDrawEntry[] = [];

function buildTileSetSignature(tiles: readonly GpuTileDrawEntry[]): string {
  if (tiles.length === 0) return "";
  return tiles
    .map(
      (tile) =>
        `${tile.key}@${tile.decodedWidth}x${tile.decodedHeight}:${tile.crop.x},${tile.crop.y},${tile.crop.width},${tile.crop.height}->${tile.world.x},${tile.world.y},${tile.world.width},${tile.world.height}`,
    )
    .join("|");
}

function isSameStringSet(
  a: ReadonlySet<string> | undefined,
  b: ReadonlySet<string> | undefined,
): boolean {
  if (a === b) return true;
  if ((a?.size ?? 0) === 0 && (b?.size ?? 0) === 0) return true;
  if (!a || !b || a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

function isSameEmptyableArray<T>(
  a: readonly T[] | undefined,
  b: readonly T[] | undefined,
): boolean {
  return a === b || ((a?.length ?? 0) === 0 && (b?.length ?? 0) === 0);
}

function isSameVectorSceneInput(
  a: MediaGpuVectorSceneInput | null,
  b: MediaGpuVectorSceneInput | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.imgW === b.imgW &&
    a.imgH === b.imgH &&
    a.visual === b.visual &&
    a.fadedOpacity === b.fadedOpacity &&
    a.objectColorState.mode === b.objectColorState.mode &&
    a.objectColorState.seed === b.objectColorState.seed &&
    a.colorConfig === b.colorConfig &&
    a.keypointSchema === b.keypointSchema &&
    isSameEmptyableArray(a.aiBoxes, b.aiBoxes) &&
    isSameStringSet(a.fadedAiIds, b.fadedAiIds) &&
    isSameEmptyableArray(a.visibleSortedUserBoxes, b.visibleSortedUserBoxes) &&
    isSameStringSet(a.selectedIds, b.selectedIds) &&
    isSameEmptyableArray(a.siblingHighlightChildBoxes, b.siblingHighlightChildBoxes) &&
    isSameStringSet(a.excludedIds, b.excludedIds)
  );
}

function isSameMaskSceneInput(
  a: MediaGpuMaskSceneInput | null,
  b: MediaGpuMaskSceneInput | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.imgW === b.imgW &&
    a.imgH === b.imgH &&
    a.visual === b.visual &&
    a.fadedOpacity === b.fadedOpacity &&
    a.objectColorState.mode === b.objectColorState.mode &&
    a.objectColorState.seed === b.objectColorState.seed &&
    isSameEmptyableArray(a.aiBoxes, b.aiBoxes) &&
    isSameStringSet(a.fadedAiIds, b.fadedAiIds) &&
    a.visibleUserBoxById === b.visibleUserBoxById &&
    isSameEmptyableArray(a.predictionMaskRecords, b.predictionMaskRecords) &&
    isSameEmptyableArray(a.annotationMaskRecords, b.annotationMaskRecords) &&
    isSameEmptyableArray(a.videoMaskRecords, b.videoMaskRecords) &&
    a.maskColorById === b.maskColorById &&
    isSameEmptyableArray(a.tiledEditorTiles, b.tiledEditorTiles) &&
    a.tiledEditorColor?.[0] === b.tiledEditorColor?.[0] &&
    a.tiledEditorColor?.[1] === b.tiledEditorColor?.[1] &&
    a.tiledEditorColor?.[2] === b.tiledEditorColor?.[2] &&
    a.tiledEditorOpacity === b.tiledEditorOpacity &&
    isSameEmptyableArray(a.compareTiles, b.compareTiles) &&
    isSameStringSet(a.excludedIds, b.excludedIds)
  );
}

export function MediaGpuUnderlay({
  sourceIdentity,
  canvasWidth,
  canvasHeight,
  panX,
  panY,
  scale,
  baseImage,
  rasterFrame = null,
  imageWidth,
  imageHeight,
  scheduler = null,
  tileRevision = 0,
  imageSmoothingEnabled,
  mediaEnhance,
  vectorSceneInput: requestedVectors = null,
  maskSceneInput: requestedMasks = null,
  camera3dProjectionInput: requestedCamera3dProjection = null,
  className,
  dprOverride,
  forceWebGl2Fallback = false,
  gpuDomain = "2d-media",
  renderWorkerFactory,
  onPresentingChange,
  onPickControllerChange,
  onVectorBackendChange,
  onCamera3DProjectionBackendChange,
}: MediaGpuUnderlayProps) {
  const runtime = getWorkbenchGpuRuntime();
  const workerEligible =
    !forceWebGl2Fallback &&
    gpuDomain === "2d-media" &&
    (renderWorkerFactory !== undefined || canUseWorkbenchRenderWorker());
  const [surfaceState, setSurfaceState] = useState<MediaCanvasSurfaceState>({
    mode: { kind: "probing" },
    canvasKey: 0,
  });
  const mode = surfaceState.mode;
  const canvasKey = surfaceState.canvasKey;
  const isWebGpuMode = mode.kind === "webgpu" || mode.kind === "webgpu-worker";
  const vectorSceneInput = isWebGpuMode ? requestedVectors : null;
  const maskSceneInput = isWebGpuMode ? requestedMasks : null;
  const camera3dProjectionInput = mode.kind === "webgpu" ? requestedCamera3dProjection : null;
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const workerClientRef = useRef<WorkbenchRenderWorkerClient | null>(null);
  const workerEpochRef = useRef(0);
  const workerUploadSeqRef = useRef(0);
  const lastWorkerSubmittedMediaKeyRef = useRef<string | null>(null);
  const lastWorkerSubmittedBaseImageRef = useRef<GpuMediaImageSource | null>(null);
  const lastWorkerSyncedOverlayRevRef = useRef<number>(-1);
  const workerOverlayRevRef = useRef(0);
  const presentationControllerRef = useRef<FramePresentationController<string> | null>(null);
  if (!presentationControllerRef.current) {
    presentationControllerRef.current = new FramePresentationController<string>({
      sourceIdentity,
      generation: 1,
      frameIndex: 0,
    });
  }
  const lastTargetSyncRef = useRef<{
    sourceIdentity: string;
    gpuDomain: WorkbenchGpuDomain;
    modeKey: string;
    viewportKey: string;
    overlayRevision: number;
  } | null>(null);
  const inFlight = useRef<{
    sourceIdentity: string;
    redraw: boolean;
    done: Promise<void>;
  } | null>(null);
  const webgpuRendererRef = useRef<WebGpuClaheSurfaceRenderer | null>(null);
  const webgl2RendererRef = useRef<WebGl2ClaheFallbackRenderer | null>(null);
  const vectorMaskPassRef = useRef<VectorMaskGpuPass | null>(null);
  const camera3dPassRef = useRef<Camera3DProjectionGpuPass | null>(null);
  const lastCamera3dBackendRef = useRef<"initializing" | "active" | "fallback" | null>(null);
  const onCamera3dBackendRef = useRef(onCamera3DProjectionBackendChange);
  onCamera3dBackendRef.current = onCamera3DProjectionBackendChange;
  const lastCamera3dSyncKeyRef = useRef<{
    input: MediaGpuCamera3DProjectionInput | null;
    imageWidth: number;
    imageHeight: number;
    pointGeneration: number;
    pointBuffer: GPUBuffer | null;
  } | null>(null);
  const gpuPickerRef = useRef<GpuR32UintPicker | null>(null);
  const vectorPackerRef = useRef<IncrementalVectorScenePacker | null>(null);
  const maskPackerRef = useRef<IncrementalBitMaskPacker | null>(null);
  const latestPackedVectorsRef = useRef<PackedVectorSceneBuffers | null>(null);
  const latestPackedMasksRef = useRef<PackedBitMaskSceneBuffers | null>(null);
  const lastVectorInputRef = useRef<MediaGpuVectorSceneInput | null>(null);
  const lastMaskInputRef = useRef<MediaGpuMaskSceneInput | null>(null);
  const lastVectorRankSeedRef = useRef<{ drawRank: number; pickId: number }>({
    drawRank: -1,
    pickId: -1,
  });
  const latestViewportRef = useRef<{
    viewport: GpuViewportTransform;
    imageWidth: number;
    imageHeight: number;
  }>({
    viewport: {
      canvasWidth: 1,
      canvasHeight: 1,
      dpr: 1,
      panX: 0,
      panY: 0,
      scale: 1,
    },
    imageWidth: 1,
    imageHeight: 1,
  });

  const presentingRef = useRef<{ presenting: boolean; backend: WorkbenchGpuBackendKind }>({
    presenting: false,
    backend: "legacy-canvas2d",
  });
  const onPresentingRef = useRef(onPresentingChange);
  onPresentingRef.current = onPresentingChange;

  const publishedPickRevRef = useRef<number | null>(null);
  const onPickControllerRef = useRef(onPickControllerChange);
  onPickControllerRef.current = onPickControllerChange;

  const updatePresenting = (presenting: boolean, backend: WorkbenchGpuBackendKind) => {
    const prev = presentingRef.current;
    if (prev.presenting === presenting && prev.backend === backend) return;
    presentingRef.current = { presenting, backend };
    onPresentingRef.current?.(presenting, backend);
  };

  const clearPickController = () => {
    if (publishedPickRevRef.current === null) return;
    publishedPickRevRef.current = null;
    onPickControllerRef.current?.(null);
  };

  const reportCamera3dBackend = (status: "initializing" | "active" | "fallback") => {
    if (lastCamera3dBackendRef.current === status) return;
    lastCamera3dBackendRef.current = status;
    onCamera3dBackendRef.current?.(status);
  };

  const createPickSummary = (
    version: ReturnType<FramePresentationController<string>["getTarget"]>,
  ): ConfirmedPickSummary<string> => ({
    version,
    resolveHit(clientX: number, clientY: number, containerRect: DOMRect) {
      const picker = gpuPickerRef.current;
      const vecPacker = vectorPackerRef.current;
      const maskPacker = maskPackerRef.current;
      const cur = latestViewportRef.current;
      if (!vecPacker || !maskPacker || cur.imageWidth <= 0 || cur.imageHeight <= 0) {
        return null;
      }
      const cssX = clientX - containerRect.left;
      const cssY = clientY - containerRect.top;
      if (
        cssX < 0 ||
        cssY < 0 ||
        cssX > cur.viewport.canvasWidth ||
        cssY > cur.viewport.canvasHeight
      ) {
        return null;
      }
      const denomW = cur.imageWidth * cur.viewport.scale;
      const denomH = cur.imageHeight * cur.viewport.scale;
      if (denomW <= 0 || denomH <= 0) return null;
      const normX = (cssX - cur.viewport.panX) / denomW;
      const normY = (cssY - cur.viewport.panY) / denomH;
      if (picker) {
        const res = picker.pickImmediateForPointerEvent({
          cssX,
          cssY,
          normX,
          normY,
          imgW: cur.imageWidth,
          imgH: cur.imageHeight,
          scale: cur.viewport.scale,
          pass: vectorMaskPassRef.current,
          viewport: cur.viewport,
          vectorPacker: vecPacker,
          maskPacker,
        });
        return res.annotationId;
      }
      const vecHit = vecPacker.pickExactAtNormalizedPoint(
        normX,
        normY,
        cur.imageWidth,
        cur.imageHeight,
        cur.viewport.scale,
      );
      const maskHit = maskPacker.pickExactAtNormalizedPoint(
        normX,
        normY,
        cur.imageWidth,
        cur.imageHeight,
      );
      let winner = vecHit;
      if (maskHit && (!winner || maskHit.drawRank >= winner.drawRank)) {
        winner = maskHit;
      }
      return winner?.annotationId ?? null;
    },
  });

  const publishPickController = (sceneRevision: number) => {
    if (publishedPickRevRef.current === sceneRevision) return;
    publishedPickRevRef.current = sceneRevision;
    const controller: GpuStagePickController = {
      backend: "webgpu",
      sceneRevision,
      async prepareHover(signal) {
        const workerClient = workerClientRef.current;
        if (workerClient && workerClient.getState() === "ready") {
          const presentation = presentationControllerRef.current;
          if (!presentation || signal.aborted || document.hidden) return;
          if (publishedPickRevRef.current !== sceneRevision) return;
          await workerClient.prepareHover(
            presentation.getTarget(),
            latestViewportRef.current.viewport,
            signal,
          );
          return;
        }
        const frame = inFlight.current;
        if (frame) await frame.done;
        if (signal.aborted || document.hidden || frame?.redraw || inFlight.current) return;
        const picker = gpuPickerRef.current;
        const pass = vectorMaskPassRef.current;
        if (!picker || !pass || publishedPickRevRef.current !== sceneRevision) return;
        await picker.prepareViewport(pass, latestViewportRef.current.viewport);
      },
      pickImmediateAtClient(clientX: number, clientY: number, containerRect: DOMRect) {
        const presentation = presentationControllerRef.current;
        if (!presentation) return null;
        return presentation.pickImmediateAtClient(clientX, clientY, containerRect);
      },
      async probeHoverAtClient(clientX: number, clientY: number, containerRect: DOMRect) {
        const presentation = presentationControllerRef.current;
        if (!presentation?.isEditable()) return null;
        const cur = latestViewportRef.current;
        const cssX = clientX - containerRect.left;
        const cssY = clientY - containerRect.top;
        if (
          cssX < 0 ||
          cssY < 0 ||
          cssX >= cur.viewport.canvasWidth ||
          cssY >= cur.viewport.canvasHeight
        ) {
          return null;
        }
        const workerClient = workerClientRef.current;
        if (workerClient && workerClient.getState() === "ready") {
          const res = await workerClient.probeHover(
            presentation.getTarget(),
            cur.viewport,
            cssX,
            cssY,
          );
          return res.annotationId;
        }
        const picker = gpuPickerRef.current;
        const pass = vectorMaskPassRef.current;
        if (!picker || !pass || !pass.hasDrawablePrimitives()) return null;
        const res = await picker.pickAtScreenPoint(pass, cur.viewport, cssX, cssY);
        return res.annotationId;
      },
      getDeclutteredLabels(query: GpuDeclutteredLabelViewportQuery) {
        const packed = latestPackedVectorsRef.current;
        const cur = latestViewportRef.current;
        if (!packed || packed.candidateLabels.length === 0) return [];
        return selectDeclutteredLabels({
          candidates: packed.candidateLabels,
          imgW: cur.imageWidth,
          imgH: cur.imageHeight,
          panX: query.panX,
          panY: query.panY,
          scale: query.scale,
          canvasWidth: query.canvasWidth,
          canvasHeight: query.canvasHeight,
          hoveredId: query.hoveredId,
        });
      },
    };
    onPickControllerRef.current?.(controller);
  };

  useEffect(() => {
    let cancelled = false;
    let request = 0;
    let awaitingRecovery = false;
    const selectFallback = () =>
      setSurfaceState((prev) =>
        prev.mode.kind === "webgl2" || prev.mode.kind === "disabled"
          ? prev
          : transitionMediaSurfaceState(prev, { kind: "webgl2", generation: prev.canvasKey + 1 }),
      );

    if (forceWebGl2Fallback) {
      selectFallback();
      return () => {
        cancelled = true;
        clearPickController();
        updatePresenting(false, "legacy-canvas2d");
      };
    }

    const syncFromRuntime = async () => {
      const current = ++request;
      if (workerEligible) {
        const status = runtime.getStatus(true);
        if (status.fallbackReason !== null) {
          awaitingRecovery = true;
          selectFallback();
          return;
        }
        setSurfaceState((prev) =>
          prev.mode.kind === "webgpu-worker"
            ? prev
            : transitionMediaSurfaceState(prev, {
                kind: "webgpu-worker",
                workerEpoch: ++workerEpochRef.current,
              }),
        );
        return;
      }
      const session = await runtime.acquireSession({ domain: gpuDomain });
      if (cancelled || current !== request) return;
      if (session && !isSoftwareAdapter(session.adapterInfo)) {
        setSurfaceState((prev) => transitionMediaSurfaceState(prev, { kind: "webgpu", session }));
      } else {
        selectFallback();
      }
    };

    const unsub = runtime.subscribe(() => {
      if (cancelled) return;
      const status = runtime.getStatus(true);
      if (status.fallbackReason !== null) {
        request++;
        awaitingRecovery = true;
        presentationControllerRef.current?.handleDeviceLoss(status.fallbackReason);
        clearPickController();
        selectFallback();
      } else if (awaitingRecovery && (status.active || workerEligible)) {
        awaitingRecovery = false;
        void syncFromRuntime();
      }
    });
    void syncFromRuntime();

    return () => {
      cancelled = true;
      unsub();
      clearPickController();
      updatePresenting(false, "legacy-canvas2d");
    };
  }, [forceWebGl2Fallback, gpuDomain, runtime, workerEligible]);

  useLayoutEffect(() => {
    camera3dPassRef.current?.dispose();
    camera3dPassRef.current = null;
    lastCamera3dSyncKeyRef.current = null;
    vectorMaskPassRef.current?.dispose();
    vectorMaskPassRef.current = null;
    gpuPickerRef.current?.dispose();
    gpuPickerRef.current = null;
    webgpuRendererRef.current?.dispose();
    webgpuRendererRef.current = null;
    webgl2RendererRef.current?.dispose();
    webgl2RendererRef.current = null;
    lastVectorInputRef.current = null;
    lastMaskInputRef.current = null;
    latestPackedVectorsRef.current = null;
    latestPackedMasksRef.current = null;

    const canvas = canvasRef.current;
    if (!canvas) {
      clearPickController();
      return;
    }

    let unregisterRetirement: (() => void) | undefined;
    let activeWorkerClient: WorkbenchRenderWorkerClient | null = null;
    let workerDisposed = false;

    if (mode.kind === "webgpu-worker") {
      if (!vectorPackerRef.current) {
        vectorPackerRef.current = new IncrementalVectorScenePacker();
      }
      if (!maskPackerRef.current) {
        maskPackerRef.current = new IncrementalBitMaskPacker();
      }
      lastWorkerSubmittedMediaKeyRef.current = null;
      lastWorkerSubmittedBaseImageRef.current = null;
      lastWorkerSyncedOverlayRevRef.current = -1;
      let workerFallbackTriggered = false;
      const fallbackFromWorker = (generationOffset: number) => {
        if (workerDisposed || workerFallbackTriggered) return;
        workerFallbackTriggered = true;
        clearPickController();
        updatePresenting(false, "legacy-canvas2d");
        latestPaintArgsRef.current.onVectorBackendChange?.("fallback");
        setSurfaceState((prev) =>
          transitionMediaSurfaceState(
            prev,
            { kind: "webgl2", generation: prev.canvasKey + generationOffset },
            true,
          ),
        );
      };
      const client = new WorkbenchRenderWorkerClient({
        runtime,
        presentationController: presentationControllerRef.current,
        createWorker: renderWorkerFactory,
        callbacks: {
          onReady: () => {
            if (workerDisposed) return;
            paintCurrentFrameRef.current();
          },
          onUnavailable: () => {
            fallbackFromWorker(1000);
          },
          onStartFailed: () => {
            fallbackFromWorker(2000);
          },
          onPresented: (confirmation) => {
            if (workerDisposed) return;
            const args = latestPaintArgsRef.current;
            const presentation = presentationControllerRef.current;
            if (!presentation) return;
            const hasOverlay = Boolean(args.vectorSceneInput || args.maskSceneInput);
            const confirmed = presentation.acceptConfirmation(confirmation, {
              pickSummary: hasOverlay ? createPickSummary(confirmation) : null,
            });
            updatePresenting(true, "webgpu");
            if (confirmed && hasOverlay) {
              publishPickController(confirmation.overlayRevision);
              args.onVectorBackendChange?.("active");
            } else {
              clearPickController();
            }
          },
          onResidentInvalidated: () => {
            if (workerDisposed) return;
            lastWorkerSubmittedMediaKeyRef.current = null;
            lastWorkerSubmittedBaseImageRef.current = null;
            paintCurrentFrameRef.current();
          },
          onFrameFailed: () => {
            if (workerDisposed) return;
            clearPickController();
          },
          onDeviceLossOrCrash: () => {
            fallbackFromWorker(2000);
          },
        },
      });
      activeWorkerClient = client;
      workerClientRef.current = client;
      void client
        .start({
          canvas,
          domain: "2d-media",
          surfaceKind: "image",
        })
        .then((result) => {
          if (!result.ok) {
            fallbackFromWorker(2000);
          }
        });
    } else if (mode.kind === "webgpu") {
      try {
        webgpuRendererRef.current = new WebGpuClaheSurfaceRenderer(runtime, mode.session, canvas);
        vectorMaskPassRef.current = new VectorMaskGpuPass(runtime, mode.session);
        gpuPickerRef.current = new GpuR32UintPicker(runtime, mode.session);
        if (!vectorPackerRef.current) {
          vectorPackerRef.current = new IncrementalVectorScenePacker();
        }
        if (!maskPackerRef.current) {
          maskPackerRef.current = new IncrementalBitMaskPacker();
        }
        unregisterRetirement = runtime.registerDomainRetirementHandler?.(gpuDomain, () => {
          inFlight.current = null;
          presentationControllerRef.current?.advanceGeneration({
            sourceIdentity: latestPaintArgsRef.current.sourceIdentity,
            frameIndex: 0,
            reason: "domain-switch",
          });
          clearPickController();
          reportCamera3dBackend("fallback");
          camera3dPassRef.current?.dispose();
          camera3dPassRef.current = null;
          lastCamera3dSyncKeyRef.current = null;
          vectorMaskPassRef.current?.dispose();
          vectorMaskPassRef.current = null;
          gpuPickerRef.current?.dispose();
          gpuPickerRef.current = null;
          webgpuRendererRef.current?.dispose();
          webgpuRendererRef.current = null;
        });
      } catch {
        presentationControllerRef.current?.handleDeviceLoss("webgpu-surface-init-failed");
        clearPickController();
        setSurfaceState((prev) =>
          transitionMediaSurfaceState(
            prev,
            { kind: "webgl2", generation: mode.session.generation + 1000 },
            true,
          ),
        );
      }
    } else if (mode.kind === "webgl2") {
      clearPickController();
      try {
        webgl2RendererRef.current = new WebGl2ClaheFallbackRenderer(canvas);
        runtime.setFallbackBackend("webgl2-media-fallback");
      } catch {
        runtime.setFallbackBackend("legacy-canvas2d");
        setSurfaceState((prev) => transitionMediaSurfaceState(prev, { kind: "disabled" }));
      }
    } else {
      clearPickController();
    }

    return () => {
      workerDisposed = true;
      if (activeWorkerClient) {
        if (workerClientRef.current === activeWorkerClient) {
          workerClientRef.current = null;
        }
        void activeWorkerClient.retire("media-underlay-cleanup");
      }
      unregisterRetirement?.();
      inFlight.current = null;
      clearPickController();
      camera3dPassRef.current?.dispose();
      camera3dPassRef.current = null;
      lastCamera3dSyncKeyRef.current = null;
      vectorMaskPassRef.current?.dispose();
      vectorMaskPassRef.current = null;
      gpuPickerRef.current?.dispose();
      gpuPickerRef.current = null;
      webgpuRendererRef.current?.dispose();
      webgpuRendererRef.current = null;
      webgl2RendererRef.current?.dispose();
      webgl2RendererRef.current = null;
    };
  }, [canvasKey, gpuDomain, mode, renderWorkerFactory, runtime]);

  const latestPaintArgsRef = useRef({
    mode,
    sourceIdentity,
    canvasWidth,
    canvasHeight,
    panX,
    panY,
    scale,
    baseImage,
    rasterFrame,
    imageWidth,
    imageHeight,
    scheduler,
    tileRevision,
    imageSmoothingEnabled,
    mediaEnhance,
    vectorSceneInput,
    maskSceneInput,
    camera3dProjectionInput,
    onVectorBackendChange,
    dprOverride,
  });
  latestPaintArgsRef.current = {
    mode,
    sourceIdentity,
    canvasWidth,
    canvasHeight,
    panX,
    panY,
    scale,
    baseImage,
    rasterFrame,
    imageWidth,
    imageHeight,
    scheduler,
    tileRevision,
    imageSmoothingEnabled,
    mediaEnhance,
    vectorSceneInput,
    maskSceneInput,
    camera3dProjectionInput,
    onVectorBackendChange,
    dprOverride,
  };

  const paintCurrentFrameRef = useRef<() => void>(() => {});
  paintCurrentFrameRef.current = () => {
    const args = latestPaintArgsRef.current;
    if (inFlight.current?.sourceIdentity === args.sourceIdentity && args.mode.kind === "webgpu") {
      inFlight.current.redraw = true;
      if (
        !isSameVectorSceneInput(args.vectorSceneInput, lastVectorInputRef.current) ||
        !isSameMaskSceneInput(args.maskSceneInput, lastMaskInputRef.current)
      ) {
        clearPickController();
      }
      return;
    }
    inFlight.current = null;
    if (args.mode.kind === "webgl2" || args.mode.kind === "disabled") {
      args.onVectorBackendChange?.("fallback");
      reportCamera3dBackend("fallback");
    } else if (args.mode.kind === "probing") {
      args.onVectorBackendChange?.("initializing");
      reportCamera3dBackend("initializing");
    }
    if (
      args.canvasWidth <= 0 ||
      args.canvasHeight <= 0 ||
      args.imageWidth <= 0 ||
      args.imageHeight <= 0
    ) {
      clearPickController();
      updatePresenting(false, "legacy-canvas2d");
      return;
    }
    const dpr =
      args.dprOverride ??
      (typeof window !== "undefined" ? Math.max(1, window.devicePixelRatio || 1) : 1);
    const viewport: GpuViewportTransform = {
      canvasWidth: args.canvasWidth,
      canvasHeight: args.canvasHeight,
      dpr,
      panX: args.panX,
      panY: args.panY,
      scale: args.scale,
    };

    const prevVp = latestViewportRef.current.viewport;
    const imageSizeChanged =
      latestViewportRef.current.imageWidth !== args.imageWidth ||
      latestViewportRef.current.imageHeight !== args.imageHeight;
    if (
      prevVp.panX !== args.panX ||
      prevVp.panY !== args.panY ||
      prevVp.scale !== args.scale ||
      prevVp.canvasWidth !== args.canvasWidth ||
      prevVp.canvasHeight !== args.canvasHeight
    ) {
      gpuPickerRef.current?.invalidateHoverCache();
    }
    latestViewportRef.current = {
      viewport,
      imageWidth: args.imageWidth,
      imageHeight: args.imageHeight,
    };

    const tiles = args.scheduler?.getTiles() ?? EMPTY_TILES;
    if (!args.baseImage && !args.rasterFrame && tiles.length === 0) {
      clearPickController();
      updatePresenting(false, "legacy-canvas2d");
      return;
    }

    if (args.mode.kind === "webgpu-worker") {
      const workerClient = workerClientRef.current;
      if (!workerClient || workerClient.getState() !== "ready") {
        args.onVectorBackendChange?.("initializing");
        return;
      }

      if (!maskPackerRef.current) {
        maskPackerRef.current = new IncrementalBitMaskPacker();
      }
      if (!vectorPackerRef.current) {
        vectorPackerRef.current = new IncrementalVectorScenePacker();
      }

      const prevVecRev = latestPackedVectorsRef.current?.revision ?? -1;
      const prevMaskRev = latestPackedMasksRef.current?.revision ?? -1;

      const maskUnchanged =
        isSameMaskSceneInput(args.maskSceneInput, lastMaskInputRef.current) &&
        (args.maskSceneInput === null || latestPackedMasksRef.current !== null);
      const packedMasks = maskUnchanged
        ? latestPackedMasksRef.current
        : args.maskSceneInput
          ? maskPackerRef.current.packMaskScene({
              ...args.maskSceneInput,
              startingDrawRank: 0,
              startingPickId: 1,
            })
          : null;
      lastMaskInputRef.current = args.maskSceneInput;

      const nextVecStartRank = packedMasks?.nextDrawRank ?? 0;
      const nextVecStartPickId = packedMasks?.nextPickId ?? 1;
      const vecUnchanged =
        isSameVectorSceneInput(args.vectorSceneInput, lastVectorInputRef.current) &&
        nextVecStartRank === lastVectorRankSeedRef.current.drawRank &&
        nextVecStartPickId === lastVectorRankSeedRef.current.pickId &&
        (args.vectorSceneInput === null || latestPackedVectorsRef.current !== null);
      const packedVectors = vecUnchanged
        ? latestPackedVectorsRef.current
        : args.vectorSceneInput
          ? vectorPackerRef.current.packImageScene({
              ...args.vectorSceneInput,
              startingDrawRank: nextVecStartRank,
              startingPickId: nextVecStartPickId,
            })
          : null;
      lastVectorInputRef.current = args.vectorSceneInput;
      lastVectorRankSeedRef.current = {
        drawRank: nextVecStartRank,
        pickId: nextVecStartPickId,
      };
      latestPackedMasksRef.current = packedMasks;
      latestPackedVectorsRef.current = packedVectors;

      const overlayChanged =
        imageSizeChanged ||
        !maskUnchanged ||
        !vecUnchanged ||
        (packedVectors?.revision ?? -1) !== prevVecRev ||
        (packedMasks?.revision ?? -1) !== prevMaskRev;
      if (overlayChanged || workerOverlayRevRef.current === 0) {
        workerOverlayRevRef.current += 1;
      }
      const combinedRevision = workerOverlayRevRef.current;

      const presentation = presentationControllerRef.current!;
      const modeKey = modeIdentityKey(args.mode);
      const viewportKey = `${viewport.canvasWidth},${viewport.canvasHeight},${viewport.dpr},${viewport.panX},${viewport.panY},${viewport.scale},${args.imageWidth},${args.imageHeight}`;
      const prevSync = lastTargetSyncRef.current;
      let baseGenerationChanged = false;
      if (!prevSync || prevSync.sourceIdentity !== args.sourceIdentity) {
        presentation.advanceGeneration({
          sourceIdentity: args.sourceIdentity,
          frameIndex: 0,
          reason: "source-switch",
          overlayRevision: combinedRevision,
        });
        baseGenerationChanged = true;
      } else if (prevSync.gpuDomain !== gpuDomain) {
        presentation.advanceGeneration({
          sourceIdentity: args.sourceIdentity,
          frameIndex: 0,
          reason: "domain-switch",
          overlayRevision: combinedRevision,
        });
        baseGenerationChanged = true;
      } else if (prevSync.modeKey !== modeKey) {
        presentation.advanceGeneration({
          sourceIdentity: args.sourceIdentity,
          frameIndex: 0,
          reason: "device-rebuild",
          overlayRevision: combinedRevision,
        });
        baseGenerationChanged = true;
      } else {
        if (prevSync.viewportKey !== viewportKey) {
          presentation.updateViewport();
        }
        if (prevSync.overlayRevision !== combinedRevision) {
          presentation.updateOverlay(combinedRevision);
        }
      }
      lastTargetSyncRef.current = {
        sourceIdentity: args.sourceIdentity,
        gpuDomain,
        modeKey,
        viewportKey,
        overlayRevision: combinedRevision,
      };
      const targetVersion = presentation.getTarget();

      workerClient.setTarget({
        target: targetVersion,
        overlayOnly: false,
        smoothing: args.imageSmoothingEnabled,
        enhanceParams: args.mediaEnhance,
      });
      workerClient.updateViewport(
        {
          sourceIdentity: targetVersion.sourceIdentity,
          generation: targetVersion.generation,
          viewportRevision: targetVersion.viewportRevision,
          viewport,
          imageWidth: args.imageWidth,
          imageHeight: args.imageHeight,
        },
        0,
      );
      if (baseGenerationChanged || lastWorkerSyncedOverlayRevRef.current !== combinedRevision) {
        lastWorkerSyncedOverlayRevRef.current = combinedRevision;
        workerClient.syncOverlay({
          target: targetVersion,
          vectors: packedVectors,
          masks: packedMasks,
          imageWidth: args.imageWidth,
          imageHeight: args.imageHeight,
        });
      }

      const tileSignature = buildTileSetSignature(tiles);
      const mediaKey = `${args.sourceIdentity}|g${targetVersion.generation}|tr${args.tileRevision}|t${tiles.length}:${tileSignature}|r${args.rasterFrame ? args.rasterFrame.kind : "none"}|${args.imageWidth}x${args.imageHeight}`;
      const needsMediaUpload =
        baseGenerationChanged ||
        lastWorkerSubmittedMediaKeyRef.current !== mediaKey ||
        lastWorkerSubmittedBaseImageRef.current !== args.baseImage ||
        presentation.getResidentBase() === null;
      if (needsMediaUpload) {
        lastWorkerSubmittedMediaKeyRef.current = mediaKey;
        lastWorkerSubmittedBaseImageRef.current = args.baseImage;
        const uploadSeq = ++workerUploadSeqRef.current;
        void (async () => {
          const [clonedBase, clonedTiles] = await Promise.all([
            cloneImageSourceToTransferableBitmap(args.baseImage),
            cloneTilesToTransferableEntries(tiles),
          ]);
          const currentClient = workerClientRef.current;
          const currentTarget = presentationControllerRef.current?.getTarget();
          if (
            uploadSeq !== workerUploadSeqRef.current ||
            currentClient !== workerClient ||
            !currentClient ||
            currentClient.getState() !== "ready" ||
            !currentTarget ||
            currentTarget.generation !== targetVersion.generation ||
            currentTarget.sourceIdentity !== targetVersion.sourceIdentity
          ) {
            if (clonedBase) {
              try {
                clonedBase.close();
              } catch {
                void 0;
              }
            }
            for (const tile of clonedTiles) {
              try {
                tile.image.close();
              } catch {
                void 0;
              }
            }
            return;
          }
          currentClient.submitImageFrame({
            sourceIdentity: targetVersion.sourceIdentity,
            generation: targetVersion.generation,
            frameIndex: 0,
            baseImage: clonedBase,
            imageWidth: args.imageWidth,
            imageHeight: args.imageHeight,
            tiles: clonedTiles,
            rasterFrame: args.rasterFrame ?? null,
            residentToken: `img-res:${targetVersion.generation}:${uploadSeq}`,
          });
        })();
      }
      return;
    }

    if (args.mode.kind === "webgpu" && webgpuRendererRef.current) {
      const overlayPass = vectorMaskPassRef.current;
      let combinedRevision = 0;

      if (overlayPass && (args.vectorSceneInput || args.maskSceneInput)) {
        if (!maskPackerRef.current) {
          maskPackerRef.current = new IncrementalBitMaskPacker();
        }
        if (!vectorPackerRef.current) {
          vectorPackerRef.current = new IncrementalVectorScenePacker();
        }
        const prevVecRev = latestPackedVectorsRef.current?.revision ?? -1;
        const prevMaskRev = latestPackedMasksRef.current?.revision ?? -1;

        const maskUnchanged =
          isSameMaskSceneInput(args.maskSceneInput, lastMaskInputRef.current) &&
          (args.maskSceneInput === null || latestPackedMasksRef.current !== null);
        const packedMasks = maskUnchanged
          ? latestPackedMasksRef.current
          : args.maskSceneInput
            ? maskPackerRef.current.packMaskScene({
                ...args.maskSceneInput,
                startingDrawRank: 0,
                startingPickId: 1,
              })
            : null;
        lastMaskInputRef.current = args.maskSceneInput;

        const nextVecStartRank = packedMasks?.nextDrawRank ?? 0;
        const nextVecStartPickId = packedMasks?.nextPickId ?? 1;
        const vecUnchanged =
          isSameVectorSceneInput(args.vectorSceneInput, lastVectorInputRef.current) &&
          nextVecStartRank === lastVectorRankSeedRef.current.drawRank &&
          nextVecStartPickId === lastVectorRankSeedRef.current.pickId &&
          (args.vectorSceneInput === null || latestPackedVectorsRef.current !== null);
        const packedVectors = vecUnchanged
          ? latestPackedVectorsRef.current
          : args.vectorSceneInput
            ? vectorPackerRef.current.packImageScene({
                ...args.vectorSceneInput,
                startingDrawRank: nextVecStartRank,
                startingPickId: nextVecStartPickId,
              })
            : null;
        lastVectorInputRef.current = args.vectorSceneInput;
        lastVectorRankSeedRef.current = {
          drawRank: nextVecStartRank,
          pickId: nextVecStartPickId,
        };

        latestPackedMasksRef.current = packedMasks;
        latestPackedVectorsRef.current = packedVectors;

        if (
          imageSizeChanged ||
          (packedVectors?.revision ?? -1) !== prevVecRev ||
          (packedMasks?.revision ?? -1) !== prevMaskRev
        ) {
          gpuPickerRef.current?.invalidateHoverCache();
          overlayPass.syncScene({
            masks: packedMasks,
            vectors: packedVectors,
            imageWidth: args.imageWidth,
            imageHeight: args.imageHeight,
          });
        }

        combinedRevision = overlayPass.getSceneRevisionKey();
      } else if (overlayPass) {
        lastMaskInputRef.current = null;
        lastVectorInputRef.current = null;
        latestPackedMasksRef.current = null;
        latestPackedVectorsRef.current = null;
        overlayPass.syncScene({
          masks: null,
          vectors: null,
          imageWidth: args.imageWidth,
          imageHeight: args.imageHeight,
        });
      }

      const presentation = presentationControllerRef.current!;
      const modeKey = modeIdentityKey(args.mode);
      const viewportKey = `${viewport.canvasWidth},${viewport.canvasHeight},${viewport.dpr},${viewport.panX},${viewport.panY},${viewport.scale},${args.imageWidth},${args.imageHeight}`;
      const prevSync = lastTargetSyncRef.current;
      if (!prevSync) {
        presentation.advanceGeneration({
          sourceIdentity: args.sourceIdentity,
          frameIndex: 0,
          reason: "source-switch",
          overlayRevision: combinedRevision,
        });
      } else if (prevSync.sourceIdentity !== args.sourceIdentity) {
        presentation.advanceGeneration({
          sourceIdentity: args.sourceIdentity,
          frameIndex: 0,
          reason: "source-switch",
          overlayRevision: combinedRevision,
        });
      } else if (prevSync.gpuDomain !== gpuDomain) {
        presentation.advanceGeneration({
          sourceIdentity: args.sourceIdentity,
          frameIndex: 0,
          reason: "domain-switch",
          overlayRevision: combinedRevision,
        });
      } else if (prevSync.modeKey !== modeKey) {
        presentation.advanceGeneration({
          sourceIdentity: args.sourceIdentity,
          frameIndex: 0,
          reason: "device-rebuild",
          overlayRevision: combinedRevision,
        });
      } else {
        if (prevSync.viewportKey !== viewportKey) {
          presentation.updateViewport();
        }
        if (prevSync.overlayRevision !== combinedRevision) {
          presentation.updateOverlay(combinedRevision);
        }
      }
      lastTargetSyncRef.current = {
        sourceIdentity: args.sourceIdentity,
        gpuDomain,
        modeKey,
        viewportKey,
        overlayRevision: combinedRevision,
      };
      const targetVersion = presentation.getTarget();

      const cam3dInput = args.camera3dProjectionInput;
      let activeCamera3dPass: Camera3DProjectionGpuPass | null = null;
      if (cam3dInput) {
        if (!camera3dPassRef.current) {
          camera3dPassRef.current = new Camera3DProjectionGpuPass(runtime, args.mode.session, {
            domain: gpuDomain,
          });
        }
        activeCamera3dPass = camera3dPassRef.current;
        const snap = cam3dInput.sharedPointSnapshot;
        const prevCamSync = lastCamera3dSyncKeyRef.current;
        const needsCamSync =
          !prevCamSync ||
          prevCamSync.input !== cam3dInput ||
          prevCamSync.imageWidth !== args.imageWidth ||
          prevCamSync.imageHeight !== args.imageHeight ||
          prevCamSync.pointGeneration !== (snap?.generation ?? -1) ||
          prevCamSync.pointBuffer !== (snap?.buffer ?? null);
        if (needsCamSync) {
          activeCamera3dPass.syncScene({
            calibration: cam3dInput.calibration,
            imageWidth: args.imageWidth,
            imageHeight: args.imageHeight,
            boxes: cam3dInput.boxes,
            highlightedIds: cam3dInput.highlightedIds,
            showBoxes: cam3dInput.showBoxes,
            liveDraft: cam3dInput.liveDraftPsrStore?.get() ?? null,
            sharedPointSnapshot: snap,
            pointDensity: cam3dInput.pointDensity,
          });
          lastCamera3dSyncKeyRef.current = {
            input: cam3dInput,
            imageWidth: args.imageWidth,
            imageHeight: args.imageHeight,
            pointGeneration: snap?.generation ?? -1,
            pointBuffer: snap?.buffer ?? null,
          };
        }
      } else if (camera3dPassRef.current) {
        camera3dPassRef.current.dispose();
        camera3dPassRef.current = null;
        lastCamera3dSyncKeyRef.current = null;
      }

      const ok = webgpuRendererRef.current.renderFrame({
        sourceIdentity: args.sourceIdentity,
        viewport,
        baseImage: args.baseImage,
        rasterFrame: args.rasterFrame,
        imageWidth: args.imageWidth,
        imageHeight: args.imageHeight,
        tiles,
        smoothing: args.imageSmoothingEnabled,
        enhanceParams: args.mediaEnhance,
        vectorMaskOverlay: args.vectorSceneInput || args.maskSceneInput ? overlayPass : null,
        camera3dProjectionOverlay: activeCamera3dPass,
      });
      if (ok) {
        const sessionGeneration = args.mode.session.generation;
        const submitted = {
          sourceIdentity: args.sourceIdentity,
          redraw: false,
          done: args.mode.session.device.queue.onSubmittedWorkDone(),
        };
        inFlight.current = submitted;
        void submitted.done.then(
          () => {
            if (inFlight.current !== submitted) return;
            inFlight.current = null;
            if (submitted.redraw) paintCurrentFrameRef.current();
          },
          () => {
            if (inFlight.current !== submitted) return;
            inFlight.current = null;
            presentation.handleDeviceLoss("webgpu-submit-failed");
            clearPickController();
            setSurfaceState((prev) =>
              transitionMediaSurfaceState(
                prev,
                { kind: "webgl2", generation: sessionGeneration },
                true,
              ),
            );
          },
        );
        const confirmed = presentation.acceptConfirmation(
          {
            ...targetVersion,
            residentToken: null,
            backend: "webgpu",
          },
          {
            pickSummary:
              args.vectorSceneInput || args.maskSceneInput
                ? createPickSummary(targetVersion)
                : null,
          },
        );
        updatePresenting(true, "webgpu");
        if (cam3dInput) {
          reportCamera3dBackend("active");
        }
        if (confirmed && (args.vectorSceneInput || args.maskSceneInput)) {
          publishPickController(combinedRevision);
          args.onVectorBackendChange?.("active");
        } else {
          clearPickController();
        }
        return;
      }
      presentation.failTarget(targetVersion, "webgpu-render-failed");
      clearPickController();
      reportCamera3dBackend("fallback");
      const failedGeneration = args.mode.session.generation;
      setSurfaceState((prev) =>
        transitionMediaSurfaceState(
          prev,
          { kind: "webgl2", generation: failedGeneration + 2000 },
          true,
        ),
      );
      return;
    }

    clearPickController();

    if (args.mode.kind === "webgl2" && webgl2RendererRef.current) {
      const presentation = presentationControllerRef.current!;
      const modeKey = modeIdentityKey(args.mode);
      const viewportKey = `${viewport.canvasWidth},${viewport.canvasHeight},${viewport.dpr},${viewport.panX},${viewport.panY},${viewport.scale},${args.imageWidth},${args.imageHeight}`;
      const prevSync = lastTargetSyncRef.current;
      if (!prevSync || prevSync.sourceIdentity !== args.sourceIdentity) {
        presentation.advanceGeneration({
          sourceIdentity: args.sourceIdentity,
          frameIndex: 0,
          reason: "source-switch",
        });
      } else if (prevSync.modeKey !== modeKey) {
        presentation.advanceGeneration({
          sourceIdentity: args.sourceIdentity,
          frameIndex: 0,
          reason: "device-rebuild",
        });
      } else if (prevSync.viewportKey !== viewportKey) {
        presentation.updateViewport();
      }
      lastTargetSyncRef.current = {
        sourceIdentity: args.sourceIdentity,
        gpuDomain,
        modeKey,
        viewportKey,
        overlayRevision: 0,
      };
      const targetVersion = presentation.getTarget();

      const t0 = performance.now();
      const ok = webgl2RendererRef.current.renderFrame({
        viewport,
        baseImage: args.baseImage,
        imageWidth: args.imageWidth,
        imageHeight: args.imageHeight,
        tiles,
        smoothing: args.imageSmoothingEnabled,
        enhanceParams: args.mediaEnhance,
      });
      if (ok) {
        presentation.acceptConfirmation({
          ...targetVersion,
          residentToken: null,
          backend: "webgl2-media-fallback",
        });
        runtime.recordFrameTelemetry({
          backend: "webgl2-media-fallback",
          mainSubmitMs: performance.now() - t0,
        });
        updatePresenting(true, "webgl2-media-fallback");
        return;
      }
      presentation.failTarget(targetVersion, "webgl2-render-failed");
      runtime.setFallbackBackend("legacy-canvas2d");
      updatePresenting(false, "legacy-canvas2d");
      setSurfaceState((prev) => transitionMediaSurfaceState(prev, { kind: "disabled" }));
      return;
    }

    updatePresenting(false, "legacy-canvas2d");
  };

  const liveDraftPsrStore = camera3dProjectionInput?.liveDraftPsrStore ?? null;
  useEffect(() => {
    if (mode.kind !== "webgpu" || !liveDraftPsrStore) return;
    return liveDraftPsrStore.subscribe(() => {
      const pass = camera3dPassRef.current;
      if (!pass) return;
      pass.updateLiveDraft(liveDraftPsrStore.get());
      paintCurrentFrameRef.current();
    });
  }, [liveDraftPsrStore, mode.kind]);

  useLayoutEffect(() => {
    paintCurrentFrameRef.current();
  }, [
    mode,
    runtime,
    sourceIdentity,
    canvasWidth,
    canvasHeight,
    panX,
    panY,
    scale,
    baseImage,
    rasterFrame,
    imageWidth,
    imageHeight,
    scheduler,
    tileRevision,
    imageSmoothingEnabled,
    mediaEnhance,
    vectorSceneInput,
    maskSceneInput,
    camera3dProjectionInput,
    onVectorBackendChange,
    dprOverride,
  ]);

  if (mode.kind === "disabled" && needsPixelEnhancementPass(mediaEnhance)) {
    return <MediaEnhancementUnavailable />;
  }
  if (mode.kind === "disabled" || mode.kind === "probing") {
    return null;
  }

  return (
    <canvas
      key={canvasKey}
      ref={canvasRef}
      aria-hidden="true"
      data-testid="workbench-media-gpu-underlay"
      data-canvas-key={String(canvasKey)}
      data-gpu-backend={
        mode.kind === "webgpu" || mode.kind === "webgpu-worker" ? "webgpu" : "webgl2-media-fallback"
      }
      data-gpu-thread={mode.kind === "webgpu-worker" ? "worker" : "main"}
      className={className ?? "pointer-events-none absolute inset-0 size-full"}
    />
  );
}

export default MediaGpuUnderlay;
