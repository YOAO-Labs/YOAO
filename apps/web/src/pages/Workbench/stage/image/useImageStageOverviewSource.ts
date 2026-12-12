import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Viewport } from "../../state/useViewportTransform";
import { fitAwareScaleRange } from "../shared/viewport/zoom";
import type { WorkbenchImageSource } from "../imagePyramid";
import { useAbortableImage } from "../useAbortableImage";
import { useImageTileScheduler } from "../useImageTileScheduler";
import { readClientTiffOverview } from "../clientTileFallback";
import type {
  ClientTiffDisplay,
  ClientTiffSamples,
  ScientificRasterFrame,
} from "../clientTileFallback.protocol";
import { DEFAULT_CLAHE_PARAMS, renderMediaRasterFrameToRgba } from "../shared/mediaImageEnhancer";
import type { ScientificRasterControlProps } from "./ScientificRasterControls";
import { resolvePyramidCoverage } from "./imageRasterCoverage";
import type {
  RasterResourceCoordinator,
  RasterResourceReservation,
} from "../shared/rasterResourceCoordinator";

export interface UseImageStageOverviewSourceParams {
  fileUrl: string | null;
  imageSource?: WorkbenchImageSource | null;
  onRetryImagePyramid?: () => Promise<void>;
  mediaKey?: string | null;
  blurhash?: string | null;
  imageWidth?: number | null;
  imageHeight?: number | null;
  vp: Viewport;
  vpSize: { w: number; h: number };
  resourceCoordinator?: RasterResourceCoordinator;
}

export function useImageStageOverviewSource({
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
}: UseImageStageOverviewSourceParams) {
  const resolvedImageSource = useMemo<WorkbenchImageSource | null>(() => {
    if (imageSource !== undefined) return imageSource;
    if (!fileUrl) return null;
    return {
      kind: "single",
      identity: mediaKey ?? fileUrl,
      url: fileUrl,
      width: imageWidth ?? undefined,
      height: imageHeight ?? undefined,
      blurhash: blurhash ?? undefined,
    };
  }, [blurhash, fileUrl, imageHeight, imageSource, imageWidth, mediaKey]);

  const imageIdentity = resolvedImageSource?.identity ?? "";
  const [pyramidRetryState, setPyramidRetryState] = useState<"idle" | "pending" | "failed">("idle");
  useEffect(() => setPyramidRetryState("idle"), [imageIdentity]);

  const retryImagePyramid = useCallback(async () => {
    if (!onRetryImagePyramid || pyramidRetryState === "pending") return;
    setPyramidRetryState("pending");
    try {
      await onRetryImagePyramid();
      setPyramidRetryState("idle");
    } catch {
      setPyramidRetryState("failed");
    }
  }, [onRetryImagePyramid, pyramidRetryState]);

  const previewUrl =
    resolvedImageSource?.kind === "single"
      ? resolvedImageSource.url
      : (resolvedImageSource?.overviewUrl ?? resolvedImageSource?.thumbnailUrl ?? null);

  const imageSourceRef = useRef<{ identity: string; url: string | null }>({
    identity: imageIdentity,
    url: previewUrl,
  });
  if (imageSourceRef.current.identity !== imageIdentity) {
    imageSourceRef.current = { identity: imageIdentity, url: previewUrl };
  } else if (!imageSourceRef.current.url && previewUrl) {
    imageSourceRef.current.url = previewUrl;
  }

  const previewSourceUrl = imageSourceRef.current.url;
  const decoded = resolvedImageSource?.kind === "single" ? resolvedImageSource.image : undefined;
  const [loaded, loadStatus] = useAbortableImage(decoded ? "" : (previewSourceUrl ?? ""));
  const image = decoded ?? loaded;
  const previewStatus = decoded ? "loaded" : loadStatus;

  const clientTiff = resolvedImageSource?.kind === "pyramid" ? resolvedImageSource : null;
  const scientific = clientTiff?.clientTiffScientific;
  const preloadedSamples = clientTiff?.clientTiffSamples ?? null;
  const rasterUrl = scientific ? clientTiff?.clientFallbackUrl : undefined;
  const [rasterData, setRasterData] = useState<{
    identity: string;
    url: string;
    samples: ClientTiffSamples;
  } | null>(null);
  const [rasterSetting, setRasterSetting] = useState<{
    identity: string;
    display: ClientTiffDisplay;
  } | null>(null);
  useEffect(() => {
    setRasterData(null);
    if (!rasterUrl || preloadedSamples) return;
    const controller = new AbortController();
    void readClientTiffOverview(rasterUrl, controller.signal).then((samples) => {
      if (!controller.signal.aborted && samples) {
        setRasterData({ identity: imageIdentity, url: rasterUrl, samples });
      }
    });
    return () => controller.abort();
  }, [imageIdentity, preloadedSamples, rasterUrl]);
  const samples =
    preloadedSamples ??
    (rasterData?.identity === imageIdentity && rasterData.url === rasterUrl
      ? rasterData.samples
      : null);
  const defaultDisplay = useMemo(() => {
    if (!scientific) return undefined;
    const display = scientific.display;
    if (
      !("autoRange" in scientific) ||
      !scientific.autoRange ||
      samples?.kind !== "multiband" ||
      display.kind !== "multiband"
    )
      return display;

    let min = Infinity;
    let max = -Infinity;
    for (const band of samples.bands) {
      for (const value of band) {
        if (!Number.isFinite(value)) continue;
        if (value < min) min = value;
        if (value > max) max = value;
      }
    }
    return min < max ? { ...display, min, max } : display;
  }, [samples, scientific]);
  const display =
    rasterSetting?.identity === imageIdentity ? rasterSetting.display : defaultDisplay;
  const rasterRenderIdentity = useMemo(
    () => (display ? `${imageIdentity}/raster/${JSON.stringify(display)}` : imageIdentity),
    [display, imageIdentity],
  );
  const rasterControls: ScientificRasterControlProps | null =
    scientific && display
      ? {
          display,
          bandCount: scientific.bandCount,
          onChange: (next) => setRasterSetting({ identity: imageIdentity, display: next }),
          onReset: () => setRasterSetting(null),
        }
      : null;

  const overviewResourceRef = useRef<RasterResourceReservation | null>(null);
  const [overviewAdmitted, setOverviewAdmitted] = useState(() => !resourceCoordinator);
  const [overviewLifecycleEpoch, setOverviewLifecycleEpoch] = useState(0);
  const [admittedSamples, setAdmittedSamples] = useState<ClientTiffSamples | null>(null);
  useLayoutEffect(() => {
    if (!samples) {
      setAdmittedSamples(null);
      return;
    }
    if (!resourceCoordinator) {
      setAdmittedSamples(samples);
      return;
    }
    const channels = samples.kind === "scalar16" ? 2 : samples.bands.length * 4;
    const reservation = resourceCoordinator.tryReserve({
      owner: "background",
      category: "background-coverage",
      priority: 1,
      bytes: samples.width * samples.height * (channels + 4),
      reconstructible: true,
      pinned: true,
    });
    if (!reservation || !reservation.commit()) {
      reservation?.release();
      setAdmittedSamples(null);
      return;
    }
    setAdmittedSamples(samples);
    const onPageHide = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      reservation.release();
      setAdmittedSamples(null);
    };
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      reservation.release();
    };
  }, [overviewLifecycleEpoch, resourceCoordinator, samples]);

  const rasterFrame = useMemo<ScientificRasterFrame | null>(() => {
    if (!samples || samples !== admittedSamples) return null;
    if (samples.kind === "scalar16" && display?.kind === "scalar16")
      return { ...samples, ...display };
    if (samples.kind === "multiband" && display?.kind === "multiband")
      return { ...samples, ...display };
    return null;
  }, [admittedSamples, display, samples]);
  const [cpuRaster, setCpuRaster] = useState<{
    frame: ScientificRasterFrame;
    canvas: HTMLCanvasElement;
  } | null>(null);
  useLayoutEffect(() => {
    if (!rasterFrame) {
      setCpuRaster(null);
      return;
    }
    const { width, height } = rasterFrame;
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const rgba = renderMediaRasterFrameToRgba(rasterFrame, {
      brightness: 1,
      contrast: 1,
      gamma: 1,
      invert: false,
      clahe: DEFAULT_CLAHE_PARAMS,
    });
    ctx.putImageData(new ImageData(rgba, width, height), 0, 0);
    setCpuRaster({ frame: rasterFrame, canvas });
  }, [rasterFrame]);
  const rasterPreview = cpuRaster && cpuRaster.frame === rasterFrame ? cpuRaster.canvas : null;

  useLayoutEffect(() => {
    overviewResourceRef.current?.release();
    overviewResourceRef.current = null;
    if (!resourceCoordinator) {
      setOverviewAdmitted(true);
      return;
    }
    if (!image?.naturalWidth || !image.naturalHeight) {
      setOverviewAdmitted(false);
      return;
    }
    const reservation = resourceCoordinator.tryReserve({
      owner: "background",
      category: "background-coverage",
      priority: 1,
      bytes: image.naturalWidth * image.naturalHeight * 4,
      reconstructible: true,
      pinned: true,
    });
    if (!reservation || !reservation.commit()) {
      reservation?.release();
      setOverviewAdmitted(false);
      return;
    }
    overviewResourceRef.current = reservation;
    setOverviewAdmitted(true);
    return () => {
      reservation.release();
      if (overviewResourceRef.current === reservation) overviewResourceRef.current = null;
    };
  }, [image, imageIdentity, overviewLifecycleEpoch, resourceCoordinator]);

  useEffect(() => {
    if (!resourceCoordinator || typeof window === "undefined") return;
    const onPageHide = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      overviewResourceRef.current?.release();
      overviewResourceRef.current = null;
      setOverviewAdmitted(false);
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) setOverviewLifecycleEpoch((value) => value + 1);
    };
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", onPageShow);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("pageshow", onPageShow);
    };
  }, [resourceCoordinator]);

  const displayImage = overviewAdmitted ? image : undefined;
  const sourceWidth =
    resolvedImageSource?.kind === "pyramid"
      ? resolvedImageSource.manifest.width
      : resolvedImageSource?.kind === "pyramid-pending" ||
          resolvedImageSource?.kind === "pyramid-failed"
        ? resolvedImageSource.width
        : resolvedImageSource?.width;
  const sourceHeight =
    resolvedImageSource?.kind === "pyramid"
      ? resolvedImageSource.manifest.height
      : resolvedImageSource?.kind === "pyramid-pending" ||
          resolvedImageSource?.kind === "pyramid-failed"
        ? resolvedImageSource.height
        : resolvedImageSource?.height;
  const imgW = sourceWidth || imageWidth || image?.naturalWidth || 900;
  const imgH = sourceHeight || imageHeight || image?.naturalHeight || 600;
  const imageScaleRange = useMemo(
    () => fitAwareScaleRange(vpSize.w, vpSize.h, imgW, imgH),
    [imgH, imgW, vpSize.h, vpSize.w],
  );
  const hasOverview = !!displayImage?.naturalWidth || !!rasterPreview;
  const imageTiles = useImageTileScheduler({
    source: resolvedImageSource,
    viewport: vp,
    viewportSize: vpSize,
    resourceCoordinator,
    clientTiffDisplay: display,
    clientTiffRenderIdentity: rasterRenderIdentity,
    clientTiffOverviewWidth: rasterPreview?.width,
  });
  const coverage =
    resolvedImageSource?.kind === "pyramid"
      ? resolvePyramidCoverage(hasOverview, imageTiles.snapshot)
      : null;
  const imageLoaded = coverage?.hasPixels ?? hasOverview;
  const imageStatus = imageLoaded ? "loaded" : previewStatus;
  const dimsReady = !!(
    (sourceWidth && sourceHeight) ||
    (imageWidth && imageHeight) ||
    imageLoaded ||
    imageStatus === "failed"
  );

  return {
    resolvedImageSource,
    imageIdentity,
    previewSourceUrl,
    rasterFrame,
    rasterPreview,
    rasterRenderIdentity,
    rasterControls,
    pyramidNeedsRecovery: coverage?.needsRecovery ?? false,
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
  };
}
