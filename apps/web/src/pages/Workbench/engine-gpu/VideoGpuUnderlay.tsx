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
import { isSoftwareAdapter, type GpuTileDrawEntry, type WorkbenchGpuBackendKind } from "./schemas";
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
  readonly onPresentingChange?: (presenting: boolean, backend: WorkbenchGpuBackendKind) => void;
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

  const presentingRef = useRef<{ presenting: boolean; backend: WorkbenchGpuBackendKind }>({
    presenting: false,
    backend: "legacy-canvas2d",
  });
  const onPresentingRef = useRef(onPresentingChange);
  onPresentingRef.current = onPresentingChange;
  const onPrecisePaintedRef = useRef(onPreciseFramePainted);
  onPrecisePaintedRef.current = onPreciseFramePainted;
  const onFramePresentedRef = useRef(onFramePresented);
  onFramePresentedRef.current = onFramePresented;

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
    videoVectorInput,
    videoMaskInput,
    dprOverride,
  };
  const latestRenderStateRef = useRef(renderState);
  latestRenderStateRef.current = renderState;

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
        maskInput === lastVideoMaskInputRef.current &&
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
        vecInput === lastVideoVecInputRef.current &&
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

  const updatePresenting = useCallback((presenting: boolean, backend: WorkbenchGpuBackendKind) => {
    const canvas = canvasRef.current;
    if (canvas && canvas.hidden === presenting) canvas.hidden = !presenting;
    const prev = presentingRef.current;
    if (prev.presenting === presenting && prev.backend === backend) return;
    presentingRef.current = { presenting, backend };
    onPresentingRef.current?.(presenting, backend);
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
        if (presentingRef.current.backend === "webgpu") {
          updatePresenting(false, "legacy-canvas2d");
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
      unregisterSink?.();
      updatePresenting(false, "legacy-canvas2d");
      vectorMaskPassRef.current?.dispose();
      vectorMaskPassRef.current = null;
      webgpuRendererRef.current?.dispose();
      webgpuRendererRef.current = null;
      webgl2RendererRef.current?.dispose();
      webgl2RendererRef.current = null;
    };
  }, [mode, runtime, sourceIdentity, syncOverlayForFrame, gpuSinkScopeKey, updatePresenting]);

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

  useLayoutEffect(() => {
    failedPlaybackFrame.current = false;
    if (!isPlaybackActive) return;
    getVideoFrameGpuSink(gpuSinkScopeKey)?.invalidateFrame();
    updatePresenting(false, "legacy-canvas2d");
  }, [isPlaybackActive, gpuSinkScopeKey, sourceIdentity, mode, updatePresenting]);

  useLayoutEffect(() => {
    if (!isPlaybackActive) return;
    if (!needsEnhancement && !needsGpuOverlay) {
      failedPlaybackFrame.current = false;
      updatePresenting(false, "legacy-canvas2d");
      return;
    }
    if (mode.kind !== "webgpu" && mode.kind !== "webgl2") return;
    const webgpu = webgpuRendererRef.current;
    const webgl2 = webgl2RendererRef.current;
    const rafId = window.requestAnimationFrame(() => {
      const cur = latestRenderStateRef.current;
      const vid = cur.videoEl;
      let backend: WorkbenchGpuBackendKind = "legacy-canvas2d";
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
            playbackVectors,
            playbackMasks,
          );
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
            },
            imageWidth: cur.imageWidth,
            imageHeight: cur.imageHeight,
            tiles: EMPTY_TILES,
            smoothing: cur.imageSmoothingEnabled,
            enhanceParams: cur.mediaEnhance,
            vectorMaskOverlay: overlay,
          });
          if (ok) backend = "webgpu";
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
            backend = "webgl2-media-fallback";
          }
        }
        if (backend === "legacy-canvas2d" && failedPlaybackFrame.current) {
          if (mode.kind === "webgpu") {
            failedWebGpuGenerationRef.current = mode.session.generation;
            setMode({ kind: "webgl2", generation: mode.session.generation });
          } else {
            runtime.setFallbackBackend("legacy-canvas2d");
            setMode({ kind: "disabled" });
          }
        }
        failedPlaybackFrame.current = backend === "legacy-canvas2d";
      }
      updatePresenting(backend !== "legacy-canvas2d", backend);
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [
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
      updatePresenting(false, "legacy-canvas2d");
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
      updatePresenting(false, "legacy-canvas2d");
      residentDisplay.residency.invalidate();
      return;
    }

    if (mode.kind === "webgpu" && webgpuRendererRef.current) {
      const renderer = webgpuRendererRef.current;
      if (!bitmapSource && !gpuResidentFrame && !nativeVideo) {
        updatePresenting(false, "legacy-canvas2d");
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
        updatePresenting(true, "webgpu");
        notifyPresentedIfApplicable();
        return;
      }
      updatePresenting(false, "legacy-canvas2d");
      residentDisplay?.residency.invalidate();
      failedWebGpuGenerationRef.current = mode.session.generation;
      setMode({ kind: "webgl2", generation: mode.session.generation });
      return;
    }

    if (mode.kind === "webgl2" && webgl2RendererRef.current) {
      const fallbackImage = bitmapSource ?? nativeVideo;
      if (!fallbackImage) {
        updatePresenting(false, "legacy-canvas2d");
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
        updatePresenting(true, "webgl2-media-fallback");
        notifyPresentedIfApplicable();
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
