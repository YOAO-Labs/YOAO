import { memo, useEffect, useRef } from "react";
import type Konva from "konva";
import { Layer, Image as KonvaImage } from "react-konva";
import type { VideoPixelSize } from "./videoKonvaCoordinates";
import type { VideoFramePresentation } from "./videoStageControls";
import {
  attachIsolatedKonvaLayerEnhancer,
  type MediaEnhanceFullParams,
} from "./shared/mediaImageEnhancer";

interface VideoKonvaMediaLayerProps {
  videoEl: HTMLVideoElement | null;
  bitmap: ImageBitmap | null;
  frameIndex?: number;
  preciseFrameIndex?: number | null;
  onPreciseFramePainted?: (frameIndex: number) => void;
  framePresentation?: VideoFramePresentation | null;
  onFramePresented?: (presentation: VideoFramePresentation) => void;
  size: VideoPixelSize;
  viewport: { w: number; h: number };
  isPlaybackActive: boolean;
  smoothing?: boolean;
  mediaFilter?: string;
  mediaEnhance?: MediaEnhanceFullParams;
  useGpuVideoPlane?: boolean;
  externalGpuPresenting?: boolean;
}

export function pickMediaImageSource(
  isPlaybackActive: boolean,
  videoEl: HTMLVideoElement | null,
  bitmap: ImageBitmap | null,
): CanvasImageSource | undefined {
  if (isPlaybackActive) return videoEl ?? undefined;
  return bitmap ?? videoEl ?? undefined;
}

function isDrawableLayer(layer: Konva.Layer | null): layer is Konva.Layer {
  return !!layer && typeof (layer as { batchDraw?: unknown }).batchDraw === "function";
}

function VideoKonvaMediaLayerComponent({
  videoEl,
  bitmap,
  frameIndex,
  preciseFrameIndex,
  onPreciseFramePainted,
  framePresentation,
  onFramePresented,
  size,
  viewport,
  isPlaybackActive,
  smoothing = true,
  mediaFilter = "",
  mediaEnhance,
  useGpuVideoPlane = true,
  externalGpuPresenting = false,
}: VideoKonvaMediaLayerProps) {
  const layerRef = useRef<Konva.Layer>(null);
  const imageRef = useRef<Konva.Image>(null);

  const renderOnCanvas =
    !externalGpuPresenting && !isPlaybackActive && (Boolean(bitmap) || !useGpuVideoPlane);
  const imageSource = renderOnCanvas ? pickMediaImageSource(false, videoEl, bitmap) : undefined;

  useEffect(() => {
    if (externalGpuPresenting) return;
    const layer = layerRef.current;
    if (!layer) return;
    if (mediaEnhance) {
      return attachIsolatedKonvaLayerEnhancer(layer, mediaEnhance);
    }
    const canvasEl = layer.getCanvas?.()._canvas;
    if (canvasEl) {
      canvasEl.style.filter = mediaFilter || "";
    }
  }, [externalGpuPresenting, mediaEnhance, mediaFilter, renderOnCanvas]);

  useEffect(() => {
    if (externalGpuPresenting || isPlaybackActive) return;
    const expectedSource = pickMediaImageSource(false, videoEl, bitmap);
    const presentation = framePresentation;
    const shouldPresent =
      !!presentation &&
      presentation.frameIndex === frameIndex &&
      presentation.image === expectedSource &&
      size.w > 0 &&
      size.h > 0 &&
      viewport.w > 0 &&
      viewport.h > 0 &&
      presentation.isCurrent() &&
      !!onFramePresented;

    if (!renderOnCanvas) {
      if (!shouldPresent || !presentation) return;
      let disposed = false;
      let rafId: number | null = null;
      const notifyNative = () => {
        if (disposed || !presentation.isCurrent()) return;
        rafId = window.requestAnimationFrame(() => {
          rafId = null;
          if (!disposed && presentation.isCurrent()) onFramePresented?.(presentation);
        });
      };
      if (videoEl && videoEl.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
        notifyNative();
      } else if (videoEl) {
        videoEl.addEventListener("loadeddata", notifyNative, { once: true });
        videoEl.addEventListener("seeked", notifyNative, { once: true });
      }
      return () => {
        disposed = true;
        if (rafId !== null) window.cancelAnimationFrame(rafId);
        if (videoEl) {
          videoEl.removeEventListener("loadeddata", notifyNative);
          videoEl.removeEventListener("seeked", notifyNative);
        }
      };
    }

    const layer = layerRef.current;
    if (!isDrawableLayer(layer)) return;
    const shouldNotify =
      !!bitmap &&
      typeof frameIndex === "number" &&
      preciseFrameIndex === frameIndex &&
      !!onPreciseFramePainted;
    const eventName = "draw.mediaFramePaint";
    let disposed = false;
    const notify = () => {
      layer.off(eventName, notify);
      if (disposed || imageRef.current?.image() !== expectedSource || !layer.isVisible()) return;
      if (shouldNotify) onPreciseFramePainted?.(frameIndex as number);
      if (shouldPresent && presentation?.isCurrent()) onFramePresented?.(presentation);
    };
    if (shouldNotify || shouldPresent) layer.on(eventName, notify);
    const repaintNative = () => {
      if (!disposed) layer.batchDraw();
    };
    if (videoEl && expectedSource === videoEl) {
      videoEl.addEventListener("loadeddata", repaintNative);
      videoEl.addEventListener("seeked", repaintNative);
    }
    layer.batchDraw();
    return () => {
      disposed = true;
      if (shouldNotify || shouldPresent) layer.off(eventName, notify);
      if (videoEl && expectedSource === videoEl) {
        videoEl.removeEventListener("loadeddata", repaintNative);
        videoEl.removeEventListener("seeked", repaintNative);
      }
    };
  }, [
    externalGpuPresenting,
    isPlaybackActive,
    renderOnCanvas,
    bitmap,
    videoEl,
    frameIndex,
    preciseFrameIndex,
    onPreciseFramePainted,
    framePresentation,
    onFramePresented,
    size.w,
    size.h,
    viewport.w,
    viewport.h,
  ]);

  return (
    <Layer name="media-bg" listening={false} visible={renderOnCanvas} ref={layerRef}>
      {imageSource && (
        <KonvaImage
          ref={imageRef}
          image={imageSource}
          x={0}
          y={0}
          width={size.w}
          height={size.h}
          listening={false}
          perfectDrawEnabled={false}
          imageSmoothingEnabled={smoothing}
        />
      )}
    </Layer>
  );
}

export const VideoKonvaMediaLayer = memo(VideoKonvaMediaLayerComponent);
