import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ImageTileScheduler } from "../stage/imageTileScheduler";
import {
  needsPixelEnhancementPass,
  type MediaEnhanceFullParams,
  type MediaRasterFrame,
} from "../stage/shared/mediaImageEnhancer";
import { MediaEnhancementUnavailable } from "./MediaEnhancementUnavailable";
import { WebGpuClaheSurfaceRenderer } from "./clahePipeline";
import { GpuR32UintPicker } from "./gpuPicker";
import {
  IncrementalBitMaskPacker,
  type BitMaskScenePackInput,
  type PackedBitMaskSceneBuffers,
} from "./maskBitTileShader";
import { getWorkbenchGpuRuntime, type WorkbenchGpuReadySession } from "./runtime";
import {
  isSoftwareAdapter,
  type GpuTileDrawEntry,
  type GpuViewportTransform,
  type WorkbenchGpuBackendKind,
} from "./schemas";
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
import { WebGl2ClaheFallbackRenderer } from "./webgl2ClaheFallback";

export type MediaGpuVectorSceneInput = Omit<
  VectorScenePackInput,
  "startingDrawRank" | "startingPickId"
>;
export type MediaGpuMaskSceneInput = Omit<
  BitMaskScenePackInput,
  "startingDrawRank" | "startingPickId"
>;

export interface MediaGpuUnderlayProps {
  readonly sourceIdentity: string;
  readonly canvasWidth: number;
  readonly canvasHeight: number;
  readonly panX: number;
  readonly panY: number;
  readonly scale: number;
  readonly baseImage: CanvasImageSource | null;
  readonly rasterFrame?: Extract<MediaRasterFrame, { kind: "scalar16" | "multiband" }> | null;
  readonly imageWidth: number;
  readonly imageHeight: number;
  readonly scheduler?: ImageTileScheduler | null;
  readonly tileRevision?: number;
  readonly imageSmoothingEnabled: boolean;
  readonly mediaEnhance: MediaEnhanceFullParams;
  readonly vectorSceneInput?: MediaGpuVectorSceneInput | null;
  readonly maskSceneInput?: MediaGpuMaskSceneInput | null;
  readonly className?: string;
  readonly dprOverride?: number;
  readonly forceWebGl2Fallback?: boolean;
  readonly onPresentingChange?: (presenting: boolean, backend: WorkbenchGpuBackendKind) => void;
  readonly onPickControllerChange?: (controller: GpuStagePickController | null) => void;
  readonly onVectorBackendChange?: (status: "initializing" | "active" | "fallback") => void;
}

type ActiveCanvasMode =
  | { readonly kind: "probing" }
  | { readonly kind: "webgpu"; readonly session: WorkbenchGpuReadySession }
  | { readonly kind: "webgl2"; readonly generation: number }
  | { readonly kind: "disabled" };

const EMPTY_TILES: readonly GpuTileDrawEntry[] = [];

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
  className,
  dprOverride,
  forceWebGl2Fallback = false,
  onPresentingChange,
  onPickControllerChange,
  onVectorBackendChange,
}: MediaGpuUnderlayProps) {
  const runtime = getWorkbenchGpuRuntime();
  const [mode, setMode] = useState<ActiveCanvasMode>({ kind: "probing" });
  const vectorSceneInput = mode.kind === "webgpu" ? requestedVectors : null;
  const maskSceneInput = mode.kind === "webgpu" ? requestedMasks : null;
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const inFlight = useRef<{
    sourceIdentity: string;
    redraw: boolean;
    done: Promise<void>;
  } | null>(null);
  const [drawRevision, setDrawRevision] = useState(0);
  const webgpuRendererRef = useRef<WebGpuClaheSurfaceRenderer | null>(null);
  const webgl2RendererRef = useRef<WebGl2ClaheFallbackRenderer | null>(null);
  const vectorMaskPassRef = useRef<VectorMaskGpuPass | null>(null);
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

  const publishPickController = (sceneRevision: number) => {
    if (publishedPickRevRef.current === sceneRevision) return;
    publishedPickRevRef.current = sceneRevision;
    const controller: GpuStagePickController = {
      backend: "webgpu",
      sceneRevision,
      async prepareHover(signal) {
        const frame = inFlight.current;
        if (frame) await frame.done;
        if (signal.aborted || document.hidden || frame?.redraw || inFlight.current) return;
        const picker = gpuPickerRef.current;
        const pass = vectorMaskPassRef.current;
        if (!picker || !pass || publishedPickRevRef.current !== sceneRevision) return;
        await picker.prepareViewport(pass, latestViewportRef.current.viewport);
      },
      pickImmediateAtClient(clientX: number, clientY: number, containerRect: DOMRect) {
        const picker = gpuPickerRef.current;
        const vecPacker = vectorPackerRef.current;
        const maskPacker = maskPackerRef.current;
        const cur = latestViewportRef.current;
        if (!picker || !vecPacker || !maskPacker || cur.imageWidth <= 0 || cur.imageHeight <= 0) {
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
      },
      async probeHoverAtClient(clientX: number, clientY: number, containerRect: DOMRect) {
        const picker = gpuPickerRef.current;
        const pass = vectorMaskPassRef.current;
        const cur = latestViewportRef.current;
        if (!picker || !pass || !pass.hasDrawablePrimitives()) return null;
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
      setMode((prev) =>
        prev.kind === "webgl2" || prev.kind === "disabled"
          ? prev
          : { kind: "webgl2", generation: 1 },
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
      const session = await runtime.acquireSession();
      if (cancelled || current !== request) return;
      if (session && !isSoftwareAdapter(session.adapterInfo)) {
        setMode((prev) =>
          prev.kind === "webgpu" && prev.session.generation === session.generation
            ? prev
            : { kind: "webgpu", session },
        );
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
        selectFallback();
      } else if (awaitingRecovery && status.active) {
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
  }, [forceWebGl2Fallback, runtime]);

  useLayoutEffect(() => {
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

    if (mode.kind === "webgpu") {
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
      } catch {
        clearPickController();
        setMode({ kind: "webgl2", generation: mode.session.generation + 1000 });
      }
    } else if (mode.kind === "webgl2") {
      clearPickController();
      try {
        webgl2RendererRef.current = new WebGl2ClaheFallbackRenderer(canvas);
        runtime.setFallbackBackend("webgl2-media-fallback");
      } catch {
        runtime.setFallbackBackend("legacy-canvas2d");
        setMode({ kind: "disabled" });
      }
    } else {
      clearPickController();
    }

    return () => {
      inFlight.current = null;
      clearPickController();
      vectorMaskPassRef.current?.dispose();
      vectorMaskPassRef.current = null;
      gpuPickerRef.current?.dispose();
      gpuPickerRef.current = null;
      webgpuRendererRef.current?.dispose();
      webgpuRendererRef.current = null;
      webgl2RendererRef.current?.dispose();
      webgl2RendererRef.current = null;
    };
  }, [mode, runtime]);

  useLayoutEffect(() => {
    if (inFlight.current?.sourceIdentity === sourceIdentity && mode.kind === "webgpu") {
      inFlight.current.redraw = true;
      if (
        vectorSceneInput !== lastVectorInputRef.current ||
        maskSceneInput !== lastMaskInputRef.current
      ) {
        clearPickController();
      }
      return;
    }
    inFlight.current = null;
    if (mode.kind === "webgl2" || mode.kind === "disabled") {
      onVectorBackendChange?.("fallback");
    } else if (mode.kind === "probing") {
      onVectorBackendChange?.("initializing");
    }
    if (canvasWidth <= 0 || canvasHeight <= 0 || imageWidth <= 0 || imageHeight <= 0) {
      clearPickController();
      updatePresenting(false, "legacy-canvas2d");
      return;
    }
    const dpr =
      dprOverride ??
      (typeof window !== "undefined" ? Math.max(1, window.devicePixelRatio || 1) : 1);
    const viewport: GpuViewportTransform = {
      canvasWidth,
      canvasHeight,
      dpr,
      panX,
      panY,
      scale,
    };

    const prevVp = latestViewportRef.current.viewport;
    const imageSizeChanged =
      latestViewportRef.current.imageWidth !== imageWidth ||
      latestViewportRef.current.imageHeight !== imageHeight;
    if (
      prevVp.panX !== panX ||
      prevVp.panY !== panY ||
      prevVp.scale !== scale ||
      prevVp.canvasWidth !== canvasWidth ||
      prevVp.canvasHeight !== canvasHeight
    ) {
      gpuPickerRef.current?.invalidateHoverCache();
    }
    latestViewportRef.current = { viewport, imageWidth, imageHeight };

    const tiles = scheduler?.getTiles() ?? EMPTY_TILES;
    if (!baseImage && !rasterFrame && tiles.length === 0) {
      clearPickController();
      updatePresenting(false, "legacy-canvas2d");
      return;
    }

    if (mode.kind === "webgpu" && webgpuRendererRef.current) {
      const overlayPass = vectorMaskPassRef.current;
      let combinedRevision = 0;

      if (overlayPass && (vectorSceneInput || maskSceneInput)) {
        if (!maskPackerRef.current) {
          maskPackerRef.current = new IncrementalBitMaskPacker();
        }
        if (!vectorPackerRef.current) {
          vectorPackerRef.current = new IncrementalVectorScenePacker();
        }
        const prevVecRev = latestPackedVectorsRef.current?.revision ?? -1;
        const prevMaskRev = latestPackedMasksRef.current?.revision ?? -1;

        const maskUnchanged =
          maskSceneInput === lastMaskInputRef.current &&
          (maskSceneInput === null || latestPackedMasksRef.current !== null);
        const packedMasks = maskUnchanged
          ? latestPackedMasksRef.current
          : maskSceneInput
            ? maskPackerRef.current.packMaskScene({
                ...maskSceneInput,
                startingDrawRank: 0,
                startingPickId: 1,
              })
            : null;
        lastMaskInputRef.current = maskSceneInput;

        const nextVecStartRank = packedMasks?.nextDrawRank ?? 0;
        const nextVecStartPickId = packedMasks?.nextPickId ?? 1;
        const vecUnchanged =
          vectorSceneInput === lastVectorInputRef.current &&
          nextVecStartRank === lastVectorRankSeedRef.current.drawRank &&
          nextVecStartPickId === lastVectorRankSeedRef.current.pickId &&
          (vectorSceneInput === null || latestPackedVectorsRef.current !== null);
        const packedVectors = vecUnchanged
          ? latestPackedVectorsRef.current
          : vectorSceneInput
            ? vectorPackerRef.current.packImageScene({
                ...vectorSceneInput,
                startingDrawRank: nextVecStartRank,
                startingPickId: nextVecStartPickId,
              })
            : null;
        lastVectorInputRef.current = vectorSceneInput;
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
            imageWidth,
            imageHeight,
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
          imageWidth,
          imageHeight,
        });
      }

      const ok = webgpuRendererRef.current.renderFrame({
        sourceIdentity,
        viewport,
        baseImage,
        rasterFrame,
        imageWidth,
        imageHeight,
        tiles,
        smoothing: imageSmoothingEnabled,
        enhanceParams: mediaEnhance,
        vectorMaskOverlay: vectorSceneInput || maskSceneInput ? overlayPass : null,
      });
      if (ok) {
        const submitted = {
          sourceIdentity,
          redraw: false,
          done: mode.session.device.queue.onSubmittedWorkDone(),
        };
        inFlight.current = submitted;
        void submitted.done.then(
          () => {
            if (inFlight.current !== submitted) return;
            inFlight.current = null;
            if (submitted.redraw) setDrawRevision((revision) => revision + 1);
          },
          () => {
            if (inFlight.current !== submitted) return;
            inFlight.current = null;
            setMode({ kind: "webgl2", generation: mode.session.generation });
          },
        );
        updatePresenting(true, "webgpu");
        if (vectorSceneInput || maskSceneInput) {
          publishPickController(combinedRevision);
          onVectorBackendChange?.("active");
        } else {
          clearPickController();
        }
        return;
      }
      clearPickController();
      setMode({ kind: "webgl2", generation: mode.session.generation + 2000 });
      return;
    }

    clearPickController();

    if (mode.kind === "webgl2" && webgl2RendererRef.current) {
      const t0 = performance.now();
      const ok = webgl2RendererRef.current.renderFrame({
        viewport,
        baseImage,
        imageWidth,
        imageHeight,
        tiles,
        smoothing: imageSmoothingEnabled,
        enhanceParams: mediaEnhance,
      });
      if (ok) {
        runtime.recordFrameTelemetry({
          backend: "webgl2-media-fallback",
          mainSubmitMs: performance.now() - t0,
        });
        updatePresenting(true, "webgl2-media-fallback");
        return;
      }
      runtime.setFallbackBackend("legacy-canvas2d");
      updatePresenting(false, "legacy-canvas2d");
      setMode({ kind: "disabled" });
      return;
    }

    updatePresenting(false, "legacy-canvas2d");
  }, [
    mode,
    runtime,
    drawRevision,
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
    onVectorBackendChange,
    dprOverride,
  ]);

  if (mode.kind === "disabled" && needsPixelEnhancementPass(mediaEnhance)) {
    return <MediaEnhancementUnavailable />;
  }
  if (mode.kind === "disabled" || mode.kind === "probing") {
    return null;
  }

  const canvasKey =
    mode.kind === "webgpu" ? `webgpu-${mode.session.generation}` : `webgl2-${mode.generation}`;

  return (
    <canvas
      key={canvasKey}
      ref={canvasRef}
      aria-hidden="true"
      data-testid="workbench-media-gpu-underlay"
      data-gpu-backend={mode.kind === "webgpu" ? "webgpu" : "webgl2-media-fallback"}
      className={className ?? "pointer-events-none absolute inset-0 size-full"}
    />
  );
}

export default MediaGpuUnderlay;
