import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { NativeVideoFrameEvidence } from "../stage/useFrameClock";
import {
  needsPixelEnhancementPass,
  type MediaEnhanceFullParams,
} from "../stage/shared/mediaImageEnhancer";
import type { CachedVideoBitmap } from "../stage/useVideoBitmapCache";
import type { DecodedVideoFrameBitmap } from "../stage/useVideoChunkDecoder";
import type { VideoFramePresentation } from "../stage/videoStageControls";
import { WebGpuClaheSurfaceRenderer } from "./clahePipeline";
import { MediaEnhancementUnavailable } from "./MediaEnhancementUnavailable";
import {
  IncrementalBitMaskPacker,
  type BitMaskScenePackInput,
  type PackedBitMaskSceneBuffers,
} from "./maskBitTileShader";
import { getWorkbenchGpuRuntime, type WorkbenchGpuReadySession } from "./runtime";
import { isSoftwareAdapter, type GpuTileDrawEntry } from "./schemas";
import { VectorMaskGpuPass } from "./VectorMaskGpuPass";
import {
  IncrementalVectorScenePacker,
  type PackedVectorSceneBuffers,
  type VideoVectorScenePackInput,
} from "./vectorPacker";
import { isHtmlVideoReadyForExternalImport } from "./videoExternalPipeline";
import { getVideoFrameGpuSink, registerVideoFrameGpuSink } from "./videoFrameSinkRegistry";
import { WebGl2ClaheFallbackRenderer } from "./webgl2ClaheFallback";

const EMPTY_TILES: readonly GpuTileDrawEntry[] = [];

export type VideoGpuVectorOverlayInput = Omit<VideoVectorScenePackInput, "startingDrawRank">;
export type VideoGpuMaskOverlayInput = Omit<
  BitMaskScenePackInput,
  "startingDrawRank" | "startingPickId"
>;

export type VideoGpuPresentation = "none" | "webgpu-overlay" | "webgpu" | "webgl2-media-fallback";

export interface VideoGpuUnderlayProps {
  readonly gpuSinkScopeKey: string;
  readonly sourceIdentity: string;
  readonly canvasWidth: number;
  readonly canvasHeight: number;
  readonly panX: number;
  readonly panY: number;
  readonly scale: number;
  readonly videoEl: HTMLVideoElement | null;
  readonly getPausedNativeFrame: (frameIndex: number) => NativeVideoFrameEvidence | null;
  readonly displayFrame: CachedVideoBitmap | DecodedVideoFrameBitmap | null;
  readonly frameIndex: number;
  readonly preciseFrameIndex: number | null;
  readonly onPreciseFramePainted?: (frameIndex: number) => void;
  readonly framePresentation?: VideoFramePresentation | null;
  readonly onFramePresented?: (presentation: VideoFramePresentation) => void;
  readonly imageWidth: number;
  readonly imageHeight: number;
  readonly isPlaybackActive: boolean;
  readonly imageSmoothingEnabled: boolean;
  readonly mediaEnhance: MediaEnhanceFullParams;
  readonly videoVectorInput?: VideoGpuVectorOverlayInput | null;
  readonly videoMaskInput?: VideoGpuMaskOverlayInput | null;
  readonly className?: string;
  readonly dprOverride?: number;
  readonly forceWebGl2Fallback?: boolean;
  readonly onPresentingChange?: (presentation: VideoGpuPresentation) => void;
}

type ActiveCanvasMode =
  | { readonly kind: "probing" }
  | { readonly kind: "native" }
  | { readonly kind: "webgpu"; readonly session: WorkbenchGpuReadySession }
  | { readonly kind: "webgl2"; readonly generation: number }
  | { readonly kind: "disabled" };

function resolveDpr(dprOverride: number | undefined): number {
  return (
    dprOverride ?? (typeof window !== "undefined" ? Math.max(1, window.devicePixelRatio || 1) : 1)
  );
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

function isSameVideoVectorInput(
  a: VideoGpuVectorOverlayInput | null,
  b: VideoGpuVectorOverlayInput | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.imgW === b.imgW &&
    a.imgH === b.imgH &&
    a.visual === b.visual &&
    a.keypointSchema === b.keypointSchema &&
    a.occludedDotFillHex === b.occludedDotFillHex &&
    a.ghost === b.ghost &&
    isSameEmptyableArray(a.entries, b.entries) &&
    isSameEmptyableArray(a.previews, b.previews) &&
    isSameEmptyableArray(a.carryOverGhosts, b.carryOverGhosts) &&
    isSameStringSet(a.excludedIds, b.excludedIds)
  );
}

function isSameVideoMaskInput(
  a: VideoGpuMaskOverlayInput | null,
  b: VideoGpuMaskOverlayInput | null,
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

export function VideoGpuUnderlay({
  gpuSinkScopeKey,
  sourceIdentity,
  canvasWidth,
  canvasHeight,
  panX,
  panY,
  scale,
  videoEl,
  getPausedNativeFrame,
  displayFrame,
  frameIndex,
  preciseFrameIndex,
  onPreciseFramePainted,
  framePresentation,
  onFramePresented,
  imageWidth,
  imageHeight,
  isPlaybackActive,
  imageSmoothingEnabled,
  mediaEnhance,
  videoVectorInput = null,
  videoMaskInput = null,
  className,
  dprOverride,
  forceWebGl2Fallback = false,
  onPresentingChange,
}: VideoGpuUnderlayProps) {
  const runtime = getWorkbenchGpuRuntime();
  const needsEnhancement = needsPixelEnhancementPass(mediaEnhance);
  const [mode, setMode] = useState<ActiveCanvasMode>({ kind: "probing" });
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const failedWebGpuGenerationRef = useRef<number | null>(null);
  const failedPlaybackFrame = useRef(false);
  const pendingPlaybackRafRef = useRef<number | null>(null);
  const webgpuRendererRef = useRef<WebGpuClaheSurfaceRenderer | null>(null);
  const webgl2RendererRef = useRef<WebGl2ClaheFallbackRenderer | null>(null);
  const vectorMaskPassRef = useRef<VectorMaskGpuPass | null>(null);
  const vectorPackerRef = useRef<IncrementalVectorScenePacker | null>(null);
  const maskPackerRef = useRef<IncrementalBitMaskPacker | null>(null);
  const lastVideoVecInputRef = useRef<VideoGpuVectorOverlayInput | null>(null);
  const lastVideoMaskInputRef = useRef<VideoGpuMaskOverlayInput | null>(null);
  const lastVideoVecStartRankRef = useRef(-1);
  const latestPackedVideoVecsRef = useRef<PackedVectorSceneBuffers | null>(null);
  const latestPackedVideoMasksRef = useRef<PackedBitMaskSceneBuffers | null>(null);

  const presentingRef = useRef<VideoGpuPresentation>("none");
  const onPresentingRef = useRef(onPresentingChange);
  onPresentingRef.current = onPresentingChange;
  const onPrecisePaintedRef = useRef(onPreciseFramePainted);
  onPrecisePaintedRef.current = onPreciseFramePainted;
  const onFramePresentedRef = useRef(onFramePresented);
  onFramePresentedRef.current = onFramePresented;

  const needsGpuOverlay =
    mode.kind === "webgpu" &&
    Boolean(
      videoVectorInput?.entries.length ||
      videoVectorInput?.previews.length ||
      videoVectorInput?.ghost ||
      videoVectorInput?.carryOverGhosts?.length ||
      videoMaskInput?.videoMaskRecords?.length ||
      videoMaskInput?.compareTiles?.length,
    );
  const playbackVectors = needsGpuOverlay ? videoVectorInput : null;
  const playbackMasks = needsGpuOverlay ? videoMaskInput : null;

  const renderState = {
    sourceIdentity,
    frameIndex,
    isPlaybackActive,
    canvasWidth,
    canvasHeight,
    panX,
    panY,
    scale,
    videoEl,
    imageWidth,
    imageHeight,
    imageSmoothingEnabled,
    mediaEnhance,
    needsEnhancement,
    needsGpuOverlay,
    videoVectorInput,
    videoMaskInput,
    playbackVectors,
    playbackMasks,
    mode,
    dprOverride,
  };
  const latestRenderStateRef = useRef(renderState);
  latestRenderStateRef.current = renderState;

  const cancelPendingPlaybackRaf = useCallback(() => {
    const rafId = pendingPlaybackRafRef.current;
    if (rafId !== null) {
      pendingPlaybackRafRef.current = null;
      window.cancelAnimationFrame(rafId);
    }
  }, []);

  const syncOverlayForFrame = useCallback(
    (
      effW: number,
      effH: number,
      vecInput: VideoGpuVectorOverlayInput | null,
      maskInput: VideoGpuMaskOverlayInput | null,
    ): VectorMaskGpuPass | null => {
      const pass = vectorMaskPassRef.current;
      if (!pass) return null;
      if (!vecInput && !maskInput) {
        lastVideoVecInputRef.current = null;
        lastVideoMaskInputRef.current = null;
        latestPackedVideoVecsRef.current = null;
        latestPackedVideoMasksRef.current = null;
        pass.syncScene({ masks: null, vectors: null, imageWidth: effW, imageHeight: effH });
        return null;
      }
      if (!maskPackerRef.current) {
        maskPackerRef.current = new IncrementalBitMaskPacker();
      }
      if (!vectorPackerRef.current) {
        vectorPackerRef.current = new IncrementalVectorScenePacker();
      }
      const maskUnchanged =
        isSameVideoMaskInput(maskInput, lastVideoMaskInputRef.current) &&
        (maskInput === null || latestPackedVideoMasksRef.current !== null);
      const packedMasks = maskUnchanged
        ? latestPackedVideoMasksRef.current
        : maskInput
          ? maskPackerRef.current.packMaskScene({
              ...maskInput,
              startingDrawRank: 0,
              startingPickId: 1,
            })
          : null;
      lastVideoMaskInputRef.current = maskInput;

      const nextVideoVecStartRank = packedMasks?.nextDrawRank ?? 0;
      const vecUnchanged =
        isSameVideoVectorInput(vecInput, lastVideoVecInputRef.current) &&
        nextVideoVecStartRank === lastVideoVecStartRankRef.current &&
        (vecInput === null || latestPackedVideoVecsRef.current !== null);
      const packedVectors = vecUnchanged
        ? latestPackedVideoVecsRef.current
        : vecInput
          ? vectorPackerRef.current.packVideoScene({
              ...vecInput,
              startingDrawRank: nextVideoVecStartRank,
            })
          : null;
      lastVideoVecInputRef.current = vecInput;
      lastVideoVecStartRankRef.current = nextVideoVecStartRank;

      if (!maskUnchanged || !vecUnchanged) {
        latestPackedVideoMasksRef.current = packedMasks;
        latestPackedVideoVecsRef.current = packedVectors;
        pass.syncScene({
          masks: packedMasks,
          vectors: packedVectors,
          imageWidth: effW,
          imageHeight: effH,
        });
      }
      return pass;
    },
    [],
  );

  const updatePresenting = useCallback((presentation: VideoGpuPresentation) => {
    const canvas = canvasRef.current;
    const hidden = presentation === "none";
    if (canvas && canvas.hidden !== hidden) canvas.hidden = hidden;
    if (presentingRef.current === presentation) return;
    presentingRef.current = presentation;
    onPresentingRef.current?.(presentation);
  }, []);

  useEffect(() => {
    let cancelled = false;
    let request = 0;
    const selectFallback = () =>
      setMode((prev) =>
        prev.kind === "webgl2" || prev.kind === "disabled"
          ? prev
          : { kind: "webgl2", generation: request },
      );
    if (forceWebGl2Fallback) {
      selectFallback();
      return;
    }

    const syncFromRuntime = async () => {
      const nextRequest = ++request;
      if (runtime.getStatus(true).fallbackReason !== null) {
        getVideoFrameGpuSink(gpuSinkScopeKey)?.invalidateFrame();
        if (presentingRef.current === "webgpu" || presentingRef.current === "webgpu-overlay") {
          updatePresenting("none");
        }
        selectFallback();
        return;
      }
      const session = await runtime.acquireSession();
      if (cancelled || request !== nextRequest) return;
      if (!session || session.generation === failedWebGpuGenerationRef.current) {
        selectFallback();
        return;
      }
      if (isSoftwareAdapter(session.adapterInfo)) {
        if (needsEnhancement) selectFallback();
        else setMode((prev) => (prev.kind === "native" ? prev : { kind: "native" }));
        return;
      }
      setMode((prev) =>
        prev.kind === "webgpu" && prev.session.generation === session.generation
          ? prev
          : { kind: "webgpu", session },
      );
    };

    const unsubscribe = runtime.subscribe(() => void syncFromRuntime());
    void syncFromRuntime();
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [forceWebGl2Fallback, gpuSinkScopeKey, needsEnhancement, runtime, updatePresenting]);

  useLayoutEffect(() => {
    lastVideoVecInputRef.current = null;
    lastVideoMaskInputRef.current = null;
    latestPackedVideoVecsRef.current = null;
    latestPackedVideoMasksRef.current = null;

    const canvas = canvasRef.current;
    if (!canvas) return;

    let unregisterSink: (() => void) | null = null;

    if (mode.kind === "webgpu") {
      try {
        const renderer = new WebGpuClaheSurfaceRenderer(runtime, mode.session, canvas);
        webgpuRendererRef.current = renderer;
        vectorMaskPassRef.current = new VectorMaskGpuPass(runtime, mode.session);
        if (!vectorPackerRef.current) {
          vectorPackerRef.current = new IncrementalVectorScenePacker();
        }
        if (!maskPackerRef.current) {
          maskPackerRef.current = new IncrementalBitMaskPacker();
        }
        unregisterSink = registerVideoFrameGpuSink(
          gpuSinkScopeKey,
          (payload, frameToken) => {
            const cur = latestRenderStateRef.current;
            if (
              cur.sourceIdentity !== sourceIdentity ||
              cur.isPlaybackActive ||
              cur.frameIndex !== payload.frameIndex ||
              cur.canvasWidth <= 0 ||
              cur.canvasHeight <= 0 ||
              runtime.getStatus(true).fallbackReason !== null
            ) {
              return false;
            }
            const effW = cur.imageWidth > 0 ? cur.imageWidth : payload.width;
            const effH = cur.imageHeight > 0 ? cur.imageHeight : payload.height;
            if (effW <= 0 || effH <= 0) return false;
            const dpr = resolveDpr(cur.dprOverride);
            const overlay = syncOverlayForFrame(
              effW,
              effH,
              cur.videoVectorInput ?? null,
              cur.videoMaskInput ?? null,
            );
            return renderer.renderFrame({
              sourceIdentity: cur.sourceIdentity,
              viewport: {
                canvasWidth: cur.canvasWidth,
                canvasHeight: cur.canvasHeight,
                dpr,
                panX: cur.panX,
                panY: cur.panY,
                scale: cur.scale,
              },
              baseImage: null,
              externalVideo: {
                source: payload.videoFrame,
                width: payload.width,
                height: payload.height,
                frameToken,
                closeSourceAfterSubmit: false,
              },
              imageWidth: effW,
              imageHeight: effH,
              tiles: EMPTY_TILES,
              smoothing: cur.imageSmoothingEnabled,
              enhanceParams: cur.mediaEnhance,
              vectorMaskOverlay: overlay,
            });
          },
          () => runtime.recordVideoExternalTelemetry({ closed: 1 }),
        );
      } catch {
        failedWebGpuGenerationRef.current = mode.session.generation;
        setMode({ kind: "webgl2", generation: mode.session.generation });
      }
    } else if (mode.kind === "webgl2") {
      try {
        webgl2RendererRef.current = new WebGl2ClaheFallbackRenderer(canvas);
        runtime.setFallbackBackend("webgl2-media-fallback");
      } catch {
        runtime.setFallbackBackend("legacy-canvas2d");
        setMode({ kind: "disabled" });
      }
    }

    return () => {
      cancelPendingPlaybackRaf();
      unregisterSink?.();
      updatePresenting("none");
      vectorMaskPassRef.current?.dispose();
      vectorMaskPassRef.current = null;
      webgpuRendererRef.current?.dispose();
      webgpuRendererRef.current = null;
      webgl2RendererRef.current?.dispose();
      webgl2RendererRef.current = null;
    };
  }, [
    cancelPendingPlaybackRaf,
    mode,
    runtime,
    sourceIdentity,
    syncOverlayForFrame,
    gpuSinkScopeKey,
    updatePresenting,
  ]);

  useLayoutEffect(() => {
    failedPlaybackFrame.current = false;
    if (!isPlaybackActive) return;
    getVideoFrameGpuSink(gpuSinkScopeKey)?.invalidateFrame();
  }, [isPlaybackActive, gpuSinkScopeKey, sourceIdentity, mode]);

  useLayoutEffect(() => {
    if (!isPlaybackActive) {
      cancelPendingPlaybackRaf();
      return;
    }
    if (!needsEnhancement && !needsGpuOverlay) {
      cancelPendingPlaybackRaf();
      failedPlaybackFrame.current = false;
      updatePresenting("none");
      return;
    }
    if (mode.kind !== "webgpu" && mode.kind !== "webgl2") {
      cancelPendingPlaybackRaf();
      return;
    }
    if (pendingPlaybackRafRef.current !== null) return;
    pendingPlaybackRafRef.current = window.requestAnimationFrame(() => {
      pendingPlaybackRafRef.current = null;
      const cur = latestRenderStateRef.current;
      if (!cur.isPlaybackActive) return;
      if (!cur.needsEnhancement && !cur.needsGpuOverlay) {
        failedPlaybackFrame.current = false;
        updatePresenting("none");
        return;
      }
      if (cur.mode.kind !== "webgpu" && cur.mode.kind !== "webgl2") return;
      const webgpu = webgpuRendererRef.current;
      const webgl2 = webgl2RendererRef.current;
      const vid = cur.videoEl;
      let presentation: VideoGpuPresentation = "none";
      if (
        vid &&
        isHtmlVideoReadyForExternalImport(vid) &&
        cur.canvasWidth > 0 &&
        cur.canvasHeight > 0 &&
        cur.imageWidth > 0 &&
        cur.imageHeight > 0
      ) {
        const dpr = resolveDpr(cur.dprOverride);
        const viewport = {
          canvasWidth: cur.canvasWidth,
          canvasHeight: cur.canvasHeight,
          dpr,
          panX: cur.panX,
          panY: cur.panY,
          scale: cur.scale,
        };
        if (webgpu) {
          const overlay = syncOverlayForFrame(
            cur.imageWidth,
            cur.imageHeight,
            cur.playbackVectors,
            cur.playbackMasks,
          );
          if (!cur.needsEnhancement && overlay) {
            if (webgpu.renderFrame({ overlayOnly: true, viewport, vectorMaskOverlay: overlay })) {
              presentation = "webgpu-overlay";
            }
          } else {
            const ok = webgpu.renderFrame({
              sourceIdentity: cur.sourceIdentity,
              viewport,
              baseImage: null,
              externalVideo: {
                source: vid,
                width: vid.videoWidth || cur.imageWidth,
                height: vid.videoHeight || cur.imageHeight,
                frameToken: `live:${cur.frameIndex}`,
                closeSourceAfterSubmit: false,
                retainFrame: false,
              },
              imageWidth: cur.imageWidth,
              imageHeight: cur.imageHeight,
              tiles: EMPTY_TILES,
              smoothing: cur.imageSmoothingEnabled,
              enhanceParams: cur.mediaEnhance,
              vectorMaskOverlay: overlay,
            });
            if (ok) presentation = "webgpu";
          }
        } else if (webgl2) {
          const t0 = performance.now();
          const ok = webgl2.renderFrame({
            viewport,
            baseImage: vid,
            imageWidth: cur.imageWidth,
            imageHeight: cur.imageHeight,
            tiles: EMPTY_TILES,
            smoothing: cur.imageSmoothingEnabled,
            enhanceParams: cur.mediaEnhance,
          });
          if (ok) {
            runtime.recordFrameTelemetry({
              backend: "webgl2-media-fallback",
              mainSubmitMs: performance.now() - t0,
            });
            presentation = "webgl2-media-fallback";
          }
        }
        if (presentation === "none" && failedPlaybackFrame.current) {
          if (cur.mode.kind === "webgpu") {
            failedWebGpuGenerationRef.current = cur.mode.session.generation;
            setMode({ kind: "webgl2", generation: cur.mode.session.generation });
          } else {
            runtime.setFallbackBackend("legacy-canvas2d");
            setMode({ kind: "disabled" });
          }
        }
        failedPlaybackFrame.current = presentation === "none";
      }
      updatePresenting(presentation);
    });
  }, [
    cancelPendingPlaybackRaf,
    isPlaybackActive,
    needsEnhancement,
    needsGpuOverlay,
    frameIndex,
    videoEl,
    imageWidth,
    imageHeight,
    canvasWidth,
    canvasHeight,
    dprOverride,
    panX,
    panY,
    scale,
    imageSmoothingEnabled,
    mediaEnhance,
    playbackVectors,
    playbackMasks,
    mode,
    runtime,
    sourceIdentity,
    syncOverlayForFrame,
    updatePresenting,
  ]);

  useLayoutEffect(() => {
    if (isPlaybackActive) return;

    if (canvasWidth <= 0 || canvasHeight <= 0 || imageWidth <= 0 || imageHeight <= 0) {
      updatePresenting("none");
      return;
    }

    const dpr = resolveDpr(dprOverride);
    const viewport = {
      canvasWidth,
      canvasHeight,
      dpr,
      panX,
      panY,
      scale,
    };

    const matchedDisplay =
      displayFrame && displayFrame.frameIndex === frameIndex ? displayFrame : null;
    const bitmapSource = matchedDisplay?.bitmap ?? null;
    const residentDisplay =
      matchedDisplay && "gpuResident" in matchedDisplay && matchedDisplay.gpuResident
        ? matchedDisplay
        : null;
    const nativeFrame = matchedDisplay ? null : getPausedNativeFrame(frameIndex);
    const nativeVideo = nativeFrame?.video ?? null;
    const gpuResidentFrame = residentDisplay
      ? {
          frameToken: residentDisplay.residency.frameToken,
          width: residentDisplay.width,
          height: residentDisplay.height,
        }
      : null;

    const notifyPresentedIfApplicable = () => {
      if (matchedDisplay && preciseFrameIndex === frameIndex) {
        onPrecisePaintedRef.current?.(frameIndex);
      }
      if (
        framePresentation?.frameIndex === frameIndex &&
        (residentDisplay
          ? framePresentation.gpuResident
          : framePresentation.image === (bitmapSource ?? nativeVideo)) &&
        framePresentation.isCurrent()
      ) {
        onFramePresentedRef.current?.(framePresentation);
      }
    };

    if (
      residentDisplay &&
      (!residentDisplay.residency.isCurrent() ||
        !gpuResidentFrame ||
        !webgpuRendererRef.current?.hasRetainedExternalVideoFrame(
          sourceIdentity,
          gpuResidentFrame.frameToken,
          gpuResidentFrame.width,
          gpuResidentFrame.height,
        ))
    ) {
      updatePresenting("none");
      residentDisplay.residency.invalidate();
      return;
    }

    if (mode.kind === "webgpu" && webgpuRendererRef.current) {
      const renderer = webgpuRendererRef.current;
      if (!bitmapSource && !gpuResidentFrame && !nativeVideo) {
        updatePresenting("none");
        return;
      }
      const overlay = syncOverlayForFrame(
        imageWidth,
        imageHeight,
        videoVectorInput,
        videoMaskInput,
      );
      let ok = false;
      if (bitmapSource) {
        ok = renderer.renderFrame({
          sourceIdentity: `${sourceIdentity}::bmp:${frameIndex}`,
          viewport,
          baseImage: bitmapSource,
          imageWidth,
          imageHeight,
          tiles: EMPTY_TILES,
          smoothing: imageSmoothingEnabled,
          enhanceParams: mediaEnhance,
          vectorMaskOverlay: overlay,
        });
      } else if (gpuResidentFrame) {
        ok = renderer.renderFrame({
          sourceIdentity,
          viewport,
          baseImage: null,
          retainedExternalFrame: gpuResidentFrame,
          imageWidth,
          imageHeight,
          tiles: EMPTY_TILES,
          smoothing: imageSmoothingEnabled,
          enhanceParams: mediaEnhance,
          vectorMaskOverlay: overlay,
        });
      } else if (nativeVideo && nativeFrame) {
        ok = renderer.renderFrame({
          sourceIdentity,
          viewport,
          baseImage: null,
          externalVideo: {
            source: nativeVideo,
            width: nativeVideo.videoWidth,
            height: nativeVideo.videoHeight,
            frameToken: `paused:${nativeFrame.mediaTime}`,
            closeSourceAfterSubmit: false,
          },
          imageWidth,
          imageHeight,
          tiles: EMPTY_TILES,
          smoothing: imageSmoothingEnabled,
          enhanceParams: mediaEnhance,
          vectorMaskOverlay: overlay,
        });
      }

      if (ok) {
        updatePresenting("webgpu");
        notifyPresentedIfApplicable();
        return;
      }
      updatePresenting("none");
      residentDisplay?.residency.invalidate();
      failedWebGpuGenerationRef.current = mode.session.generation;
      setMode({ kind: "webgl2", generation: mode.session.generation });
      return;
    }

    if (mode.kind === "webgl2" && webgl2RendererRef.current) {
      const fallbackImage = bitmapSource ?? nativeVideo;
      if (!fallbackImage) {
        updatePresenting("none");
        return;
      }
      const t0 = performance.now();
      const ok = webgl2RendererRef.current.renderFrame({
        viewport,
        baseImage: fallbackImage,
        imageWidth,
        imageHeight,
        tiles: EMPTY_TILES,
        smoothing: imageSmoothingEnabled,
        enhanceParams: mediaEnhance,
      });
      if (ok) {
        runtime.recordFrameTelemetry({
          backend: "webgl2-media-fallback",
          mainSubmitMs: performance.now() - t0,
        });
        updatePresenting("webgl2-media-fallback");
        notifyPresentedIfApplicable();
        return;
      }
      runtime.setFallbackBackend("legacy-canvas2d");
      updatePresenting("none");
      setMode({ kind: "disabled" });
      return;
    }

    updatePresenting("none");
  }, [
    mode,
    runtime,
    sourceIdentity,
    canvasWidth,
    canvasHeight,
    panX,
    panY,
    scale,
    getPausedNativeFrame,
    displayFrame,
    frameIndex,
    preciseFrameIndex,
    framePresentation,
    imageWidth,
    imageHeight,
    isPlaybackActive,
    imageSmoothingEnabled,
    mediaEnhance,
    videoVectorInput,
    videoMaskInput,
    dprOverride,
    syncOverlayForFrame,
    updatePresenting,
  ]);

  if (mode.kind === "disabled" && needsEnhancement) {
    return <MediaEnhancementUnavailable />;
  }
  if (mode.kind === "disabled" || mode.kind === "probing" || mode.kind === "native") {
    return null;
  }

  const canvasKey =
    mode.kind === "webgpu" ? `webgpu-${mode.session.generation}` : `webgl2-${mode.generation}`;

  return (
    <canvas
      key={canvasKey}
      ref={canvasRef}
      hidden
      aria-hidden="true"
      data-testid="workbench-video-gpu-underlay"
      data-gpu-backend={mode.kind === "webgpu" ? "webgpu" : "webgl2-media-fallback"}
      className={className ?? "pointer-events-none absolute inset-0 size-full"}
    />
  );
}

export default VideoGpuUnderlay;
