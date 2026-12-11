import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ImageTileScheduler } from "../stage/imageTileScheduler";
import type { MediaEnhanceFullParams, MediaRasterFrame } from "../stage/shared/mediaImageEnhancer";
import { WebGpuClaheSurfaceRenderer } from "./clahePipeline";
import { getWorkbenchGpuRuntime, type WorkbenchGpuReadySession } from "./runtime";
import type { GpuTileDrawEntry, WorkbenchGpuBackendKind } from "./schemas";
import { WebGl2ClaheFallbackRenderer } from "./webgl2ClaheFallback";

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
  readonly className?: string;
  readonly dprOverride?: number;
  readonly onPresentingChange?: (presenting: boolean, backend: WorkbenchGpuBackendKind) => void;
}

type ActiveCanvasMode =
  | { readonly kind: "probing" }
  | { readonly kind: "webgpu"; readonly session: WorkbenchGpuReadySession }
  | { readonly kind: "webgl2"; readonly generation: number }
  | { readonly kind: "disabled" };

function collectSchedulerTiles(
  scheduler: ImageTileScheduler | null | undefined,
): GpuTileDrawEntry[] {
  if (!scheduler) return [];
  const raw = scheduler.getTiles();
  const entries: GpuTileDrawEntry[] = new Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) {
    const t = raw[i];
    entries[i] = {
      key: t.key,
      image: t.image,
      decodedWidth: t.decodedWidth,
      decodedHeight: t.decodedHeight,
      crop: t.crop,
      world: t.world,
    };
  }
  return entries;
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
  className,
  dprOverride,
  onPresentingChange,
}: MediaGpuUnderlayProps) {
  const runtime = getWorkbenchGpuRuntime();
  const [mode, setMode] = useState<ActiveCanvasMode>({ kind: "probing" });
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const webgpuRendererRef = useRef<WebGpuClaheSurfaceRenderer | null>(null);
  const webgl2RendererRef = useRef<WebGl2ClaheFallbackRenderer | null>(null);
  const presentingRef = useRef<{ presenting: boolean; backend: WorkbenchGpuBackendKind }>({
    presenting: false,
    backend: "legacy-canvas2d",
  });
  const onPresentingRef = useRef(onPresentingChange);
  onPresentingRef.current = onPresentingChange;

  const updatePresenting = (presenting: boolean, backend: WorkbenchGpuBackendKind) => {
    const prev = presentingRef.current;
    if (prev.presenting === presenting && prev.backend === backend) return;
    presentingRef.current = { presenting, backend };
    onPresentingRef.current?.(presenting, backend);
  };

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
  }, [runtime]);

  useLayoutEffect(() => {
    webgpuRendererRef.current?.dispose();
    webgpuRendererRef.current = null;
    webgl2RendererRef.current?.dispose();
    webgl2RendererRef.current = null;

    const canvas = canvasRef.current;
    if (!canvas) return;

    if (mode.kind === "webgpu") {
      try {
        webgpuRendererRef.current = new WebGpuClaheSurfaceRenderer(runtime, mode.session, canvas);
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
      webgpuRendererRef.current?.dispose();
      webgpuRendererRef.current = null;
      webgl2RendererRef.current?.dispose();
      webgl2RendererRef.current = null;
    };
  }, [mode, runtime]);

  useLayoutEffect(() => {
    if (canvasWidth <= 0 || canvasHeight <= 0 || imageWidth <= 0 || imageHeight <= 0) {
      updatePresenting(false, "legacy-canvas2d");
      return;
    }
    const dpr =
      dprOverride ??
      (typeof window !== "undefined" ? Math.max(1, window.devicePixelRatio || 1) : 1);
    const viewport = {
      canvasWidth,
      canvasHeight,
      dpr,
      panX,
      panY,
      scale,
    };
    const tiles = collectSchedulerTiles(scheduler);

    if (mode.kind === "webgpu" && webgpuRendererRef.current) {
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
      });
      if (ok) {
        updatePresenting(true, "webgpu");
        return;
      }
      setMode({ kind: "webgl2", generation: mode.session.generation + 2000 });
      return;
    }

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
    baseImage,
    rasterFrame,
    imageWidth,
    imageHeight,
    scheduler,
    tileRevision,
    imageSmoothingEnabled,
    mediaEnhance,
    dprOverride,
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
      data-testid="workbench-media-gpu-underlay"
      data-gpu-backend={mode.kind === "webgpu" ? "webgpu" : "webgl2-media-fallback"}
      className={className ?? "pointer-events-none absolute inset-0 size-full"}
    />
  );
}

export default MediaGpuUnderlay;
