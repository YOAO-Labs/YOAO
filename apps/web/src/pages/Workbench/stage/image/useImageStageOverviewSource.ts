import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Viewport } from "../../state/useViewportTransform";
import { fitAwareScaleRange } from "../shared/viewport/zoom";
import type { WorkbenchImageSource } from "../imagePyramid";
import { useAbortableImage } from "../useAbortableImage";
import { useImageTileScheduler } from "../useImageTileScheduler";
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
  const imageStatus = decoded ? "loaded" : loadStatus;

  const overviewResourceRef = useRef<RasterResourceReservation | null>(null);
  const [overviewAdmitted, setOverviewAdmitted] = useState(() => !resourceCoordinator);
  const [overviewLifecycleEpoch, setOverviewLifecycleEpoch] = useState(0);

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
  const imageLoaded = !!displayImage?.naturalWidth;
  const dimsReady = !!(
    (sourceWidth && sourceHeight) ||
    (imageWidth && imageHeight) ||
    imageLoaded ||
    imageStatus === "failed"
  );
  const imageTiles = useImageTileScheduler({
    source: resolvedImageSource,
    viewport: vp,
    viewportSize: vpSize,
    resourceCoordinator,
  });

  return {
    resolvedImageSource,
    imageIdentity,
    previewSourceUrl,
    overviewAdmitted,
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
