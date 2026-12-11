import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { MediaEnhanceFullParams } from "../stage/shared/mediaImageEnhancer";
import type { CachedVideoBitmap } from "../stage/useVideoBitmapCache";
import type { DecodedVideoFrameBitmap } from "../stage/useVideoChunkDecoder";
import type { VideoFramePresentation } from "../stage/videoStageControls";
import { WebGpuClaheSurfaceRenderer } from "./clahePipeline";
import { getWorkbenchGpuRuntime, type WorkbenchGpuReadySession } from "./runtime";
import type { GpuTileDrawEntry, WorkbenchGpuBackendKind } from "./schemas";
import { isHtmlVideoReadyForExternalImport } from "./videoExternalPipeline";
import { registerVideoFrameGpuSink } from "./videoFrameSinkRegistry";
import { WebGl2ClaheFallbackRenderer } from "./webgl2ClaheFallback";

const EMPTY_TILES: readonly GpuTileDrawEntry[] = [];

export interface VideoGpuUnderlayProps {
  readonly taskId: string | null | undefined;
  readonly sourceIdentity: string;
  readonly canvasWidth: number;
  readonly canvasHeight: number;
  readonly panX: number;
  readonly panY: number;
  readonly scale: number;
  readonly videoEl: HTMLVideoElement | null;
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
  readonly className?: string;
  readonly dprOverride?: number;
  readonly onPresentingChange?: (presenting: boolean, backend: WorkbenchGpuBackendKind) => void;
}

type ActiveCanvasMode =
  | { readonly kind: "probing" }
  | { readonly kind: "webgpu"; readonly session: WorkbenchGpuReadySession }
  | { readonly kind: "webgl2"; readonly generation: number }
  | { readonly kind: "disabled" };

function resolveDpr(dprOverride: number | undefined): number {
  return (
    dprOverride ?? (typeof window !== "undefined" ? Math.max(1, window.devicePixelRatio || 1) : 1)
  );
}

export function VideoGpuUnderlay({
  taskId,
  sourceIdentity,
  canvasWidth,
  canvasHeight,
  panX,
  panY,
  scale,
  videoEl,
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
  className,
  dprOverride,
  onPresentingChange,
}: VideoGpuUnderlayProps) {
  const runtime = getWorkbenchGpuRuntime();
  const [mode, setMode] = useState<ActiveCanvasMode>({ kind: "probing" });
  const [videoEventTick, setVideoEventTick] = useState(0);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const webgpuRendererRef = useRef<WebGpuClaheSurfaceRenderer | null>(null);
  const webgl2RendererRef = useRef<WebGl2ClaheFallbackRenderer | null>(null);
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
  const isPlaybackActiveRef = useRef(isPlaybackActive);
  isPlaybackActiveRef.current = isPlaybackActive;

  const latestRenderStateRef = useRef({
    sourceIdentity,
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
    dprOverride,
  });
  latestRenderStateRef.current = {
    sourceIdentity,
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
    dprOverride,
  };

  const updatePresenting = useCallback((presenting: boolean, backend: WorkbenchGpuBackendKind) => {
    const prev = presentingRef.current;
    if (prev.presenting === presenting && prev.backend === backend) return;
    presentingRef.current = { presenting, backend };
    onPresentingRef.current?.(presenting, backend);
  }, []);

  useEffect(() => {
    let cancelled = false;
    let fallbackGen = 0;

    const syncFromRuntime = async () => {
      const session = await runtime.acquireSession();
      if (cancelled) return;
      if (session) {
        setMode((prev) =>
          prev.kind === "webgpu" && prev.session.generation === session.generation
            ? prev
            : { kind: "webgpu", session },
        );
      } else {
        fallbackGen += 1;
        setMode((prev) =>
          prev.kind === "webgl2" ? prev : { kind: "webgl2", generation: fallbackGen },
        );
      }
    };

    void syncFromRuntime();
    const unsub = runtime.subscribe(() => {
      if (cancelled) return;
      const status = runtime.getStatus(true);
      if (status.fallbackReason !== null) {
        fallbackGen += 1;
        setMode({ kind: "webgl2", generation: fallbackGen });
      }
    });

    return () => {
      cancelled = true;
      unsub();
      updatePresenting(false, "legacy-canvas2d");
    };
  }, [runtime, updatePresenting]);

  useEffect(() => {
    if (!videoEl) return;
    const bump = () => {
      if (!isPlaybackActiveRef.current) {
        setVideoEventTick((n) => n + 1);
      }
    };
    videoEl.addEventListener("loadeddata", bump);
    videoEl.addEventListener("seeked", bump);
    videoEl.addEventListener("canplay", bump);
    return () => {
      videoEl.removeEventListener("loadeddata", bump);
      videoEl.removeEventListener("seeked", bump);
      videoEl.removeEventListener("canplay", bump);
    };
  }, [videoEl]);

  useLayoutEffect(() => {
    webgpuRendererRef.current?.dispose();
    webgpuRendererRef.current = null;
    webgl2RendererRef.current?.dispose();
    webgl2RendererRef.current = null;

    const canvas = canvasRef.current;
    if (!canvas) return;

    let unregisterSink: (() => void) | null = null;

    if (mode.kind === "webgpu") {
      try {
        const renderer = new WebGpuClaheSurfaceRenderer(runtime, mode.session, canvas);
        webgpuRendererRef.current = renderer;
        if (taskId) {
          unregisterSink = registerVideoFrameGpuSink(taskId, (payload) => {
            const cur = latestRenderStateRef.current;
            const activeRenderer = webgpuRendererRef.current;
            if (!activeRenderer || cur.canvasWidth <= 0 || cur.canvasHeight <= 0) {
              return false;
            }
            const effW = cur.imageWidth > 0 ? cur.imageWidth : payload.width;
            const effH = cur.imageHeight > 0 ? cur.imageHeight : payload.height;
            if (effW <= 0 || effH <= 0) return false;
            const dpr = resolveDpr(cur.dprOverride);
            const ok = activeRenderer.renderFrame({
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
                frameToken: `frame:${payload.frameIndex}`,
                closeSourceAfterSubmit: true,
              },
              imageWidth: effW,
              imageHeight: effH,
              tiles: EMPTY_TILES,
              smoothing: cur.imageSmoothingEnabled,
              enhanceParams: cur.mediaEnhance,
            });
            if (ok) {
              updatePresenting(true, "webgpu");
            }
            return ok;
          });
        }
      } catch {
        setMode({ kind: "webgl2", generation: mode.session.generation + 1000 });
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
      webgpuRendererRef.current?.dispose();
      webgpuRendererRef.current = null;
      webgl2RendererRef.current?.dispose();
      webgl2RendererRef.current = null;
    };
  }, [mode, runtime, taskId, updatePresenting]);

  useEffect(() => {
    if (!isPlaybackActive) return;
    if (mode.kind !== "webgpu" && mode.kind !== "webgl2") return;

    let cancelled = false;
    let rafId: number | null = null;
    let tick = 0;

    const renderPlaybackStep = () => {
      if (cancelled) return;
      tick += 1;
      const cur = latestRenderStateRef.current;
      const vid = cur.videoEl;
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
        if (mode.kind === "webgpu" && webgpuRendererRef.current) {
          const ok = webgpuRendererRef.current.renderFrame({
            sourceIdentity: cur.sourceIdentity,
            viewport,
            baseImage: null,
            externalVideo: {
              source: vid,
              width: vid.videoWidth || cur.imageWidth,
              height: vid.videoHeight || cur.imageHeight,
              frameToken: `live:${tick}`,
              closeSourceAfterSubmit: false,
            },
            imageWidth: cur.imageWidth,
            imageHeight: cur.imageHeight,
            tiles: EMPTY_TILES,
            smoothing: cur.imageSmoothingEnabled,
            enhanceParams: cur.mediaEnhance,
          });
          if (ok) {
            updatePresenting(true, "webgpu");
          }
        } else if (mode.kind === "webgl2" && webgl2RendererRef.current) {
          const t0 = performance.now();
          const ok = webgl2RendererRef.current.renderFrame({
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
            updatePresenting(true, "webgl2-media-fallback");
          }
        }
      }
      rafId = window.requestAnimationFrame(renderPlaybackStep);
    };

    rafId = window.requestAnimationFrame(renderPlaybackStep);
    return () => {
      cancelled = true;
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, [isPlaybackActive, mode, runtime, updatePresenting]);

  useLayoutEffect(() => {
    void videoEventTick;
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
    const gpuResidentFrame =
      matchedDisplay && "gpuResident" in matchedDisplay && matchedDisplay.gpuResident
        ? {
            frameToken: `frame:${frameIndex}`,
            width: matchedDisplay.width,
            height: matchedDisplay.height,
          }
        : null;
    const videoReady = Boolean(videoEl && isHtmlVideoReadyForExternalImport(videoEl));

    const notifyPresentedIfApplicable = () => {
      if (matchedDisplay && preciseFrameIndex === frameIndex) {
        onPrecisePaintedRef.current?.(frameIndex);
      }
      if (
        framePresentation &&
        framePresentation.frameIndex === frameIndex &&
        framePresentation.isCurrent()
      ) {
        onFramePresentedRef.current?.(framePresentation);
      }
    };

    if (mode.kind === "webgpu" && webgpuRendererRef.current) {
      const renderer = webgpuRendererRef.current;
      if (!bitmapSource && !gpuResidentFrame && !videoReady) {
        return;
      }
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
        });
      } else if (gpuResidentFrame) {
        ok = renderer.renderFrame({
          sourceIdentity,
          viewport,
          baseImage: videoReady ? videoEl : null,
          retainedExternalFrame: gpuResidentFrame,
          imageWidth,
          imageHeight,
          tiles: EMPTY_TILES,
          smoothing: imageSmoothingEnabled,
          enhanceParams: mediaEnhance,
        });
      } else if (videoReady && videoEl) {
        ok = renderer.renderFrame({
          sourceIdentity,
          viewport,
          baseImage: null,
          externalVideo: {
            source: videoEl,
            width: videoEl.videoWidth || imageWidth,
            height: videoEl.videoHeight || imageHeight,
            frameToken: `paused:${frameIndex}:${Math.round(videoEl.currentTime * 10000)}`,
            closeSourceAfterSubmit: false,
          },
          imageWidth,
          imageHeight,
          tiles: EMPTY_TILES,
          smoothing: imageSmoothingEnabled,
          enhanceParams: mediaEnhance,
        });
      }

      if (ok) {
        updatePresenting(true, "webgpu");
        notifyPresentedIfApplicable();
        return;
      }
      setMode({ kind: "webgl2", generation: mode.session.generation + 2000 });
      return;
    }

    if (mode.kind === "webgl2" && webgl2RendererRef.current) {
      const fallbackImage = bitmapSource ?? (videoReady ? videoEl : null);
      if (!fallbackImage) {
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
    videoEl,
    displayFrame,
    frameIndex,
    preciseFrameIndex,
    framePresentation,
    imageWidth,
    imageHeight,
    isPlaybackActive,
    imageSmoothingEnabled,
    mediaEnhance,
    dprOverride,
    videoEventTick,
    updatePresenting,
  ]);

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
      data-testid="workbench-video-gpu-underlay"
      data-gpu-backend={mode.kind === "webgpu" ? "webgpu" : "webgl2-media-fallback"}
      className={className ?? "pointer-events-none absolute inset-0 size-full"}
    />
  );
}

export default VideoGpuUnderlay;
