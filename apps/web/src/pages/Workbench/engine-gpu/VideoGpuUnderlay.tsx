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
import {
  FramePresentationController,
  type ConfirmedPickSummary,
  type PresentationTarget,
} from "./framePresentationProtocol";
import { GpuR32UintPicker } from "./gpuPicker";
import { MediaEnhancementUnavailable } from "./MediaEnhancementUnavailable";
import {
  IncrementalBitMaskPacker,
  type BitMaskScenePackInput,
  type PackedBitMaskSceneBuffers,
} from "./maskBitTileShader";
import { getWorkbenchGpuRuntime, type WorkbenchGpuReadySession } from "./runtime";
import { isSoftwareAdapter, type GpuTileDrawEntry, type GpuViewportTransform } from "./schemas";
import type {
  GpuDeclutteredLabelViewportQuery,
  GpuStagePickController,
} from "./unifiedGpuExperiment";
import { VectorMaskGpuPass } from "./VectorMaskGpuPass";
import {
  IncrementalVectorScenePacker,
  selectDeclutteredLabels,
  type PackedVectorSceneBuffers,
  type VideoVectorScenePackInput,
} from "./vectorPacker";
import { isHtmlVideoReadyForExternalImport } from "./videoExternalPipeline";
import {
  getDirectVideoRenderChannel,
  getVideoFrameGpuSink,
  registerDirectVideoRenderChannel,
  registerVideoFrameGpuSink,
  type VideoFrameGpuResidency,
} from "./videoFrameSinkRegistry";
import {
  WorkbenchRenderWorkerClient,
  type WorkbenchRenderWorkerFactory,
} from "./workbenchRenderWorkerClient";
import { canUseWorkbenchRenderWorker } from "./workbenchRenderWorkerProtocol";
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
  readonly renderWorkerFactory?: WorkbenchRenderWorkerFactory;
  readonly onPresentingChange?: (presentation: VideoGpuPresentation) => void;
  readonly onPickControllerChange?: (controller: GpuStagePickController | null) => void;
}

type ActiveCanvasMode =
  | { readonly kind: "probing" }
  | { readonly kind: "native" }
  | { readonly kind: "webgpu"; readonly session: WorkbenchGpuReadySession }
  | { readonly kind: "webgpu-worker"; readonly workerEpoch: number }
  | { readonly kind: "webgl2"; readonly generation: number }
  | { readonly kind: "disabled" };

interface VideoCanvasSurfaceState {
  readonly mode: ActiveCanvasMode;
  readonly canvasKey: number;
}

function isSameVideoCanvasMode(left: ActiveCanvasMode, right: ActiveCanvasMode): boolean {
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

function transitionVideoSurfaceState(
  prev: VideoCanvasSurfaceState,
  nextMode: ActiveCanvasMode,
  forceCanvasRebuild = false,
): VideoCanvasSurfaceState {
  if (!forceCanvasRebuild && isSameVideoCanvasMode(prev.mode, nextMode)) {
    return prev;
  }
  const mountsCanvas =
    nextMode.kind === "webgpu" || nextMode.kind === "webgpu-worker" || nextMode.kind === "webgl2";
  return {
    mode: nextMode,
    canvasKey: mountsCanvas ? prev.canvasKey + 1 : prev.canvasKey,
  };
}

function videoModeIdentityKey(mode: ActiveCanvasMode): string {
  if (mode.kind === "webgpu") return `webgpu:${mode.session.generation}`;
  if (mode.kind === "webgpu-worker") return `webgpu-worker:${mode.workerEpoch}`;
  if (mode.kind === "webgl2") return `webgl2:${mode.generation}`;
  return mode.kind;
}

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
    a.startingPickId === b.startingPickId &&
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
  renderWorkerFactory,
  onPresentingChange,
  onPickControllerChange,
}: VideoGpuUnderlayProps) {
  const runtime = getWorkbenchGpuRuntime();
  const needsEnhancement = needsPixelEnhancementPass(mediaEnhance);
  const needsMainThreadVideoPlayback = isPlaybackActive && needsEnhancement;
  const workerEligible =
    !forceWebGl2Fallback &&
    !needsMainThreadVideoPlayback &&
    (renderWorkerFactory !== undefined || canUseWorkbenchRenderWorker());
  const [surfaceState, setSurfaceState] = useState<VideoCanvasSurfaceState>({
    mode: { kind: "probing" },
    canvasKey: 0,
  });
  const mode = surfaceState.mode;
  const canvasKey = surfaceState.canvasKey;
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const workerClientRef = useRef<WorkbenchRenderWorkerClient | null>(null);
  const workerEpochRef = useRef(0);
  const [workerReadySeq, setWorkerReadySeq] = useState(0);
  const workerUploadSeqRef = useRef(0);
  const workerOverlayRevRef = useRef(0);
  const lastWorkerOverlaySyncedRevRef = useRef(-1);
  const workerPausedFrameRef = useRef<{
    key: string;
    source: ImageBitmap | HTMLVideoElement | null;
    token: string | number;
    notify: () => void;
  } | null>(null);
  const directResidencyRef = useRef<VideoFrameGpuResidency | null>(null);
  const directResidencyMetaRef = useRef<{
    readonly sourceIdentity: string;
    readonly generation: number;
    readonly frameIndex: number;
  } | null>(null);
  const lastConfirmedFramePresentationRef = useRef<VideoFramePresentation | null>(null);
  const presentationControllerRef = useRef<FramePresentationController<string> | null>(null);
  if (!presentationControllerRef.current) {
    presentationControllerRef.current = new FramePresentationController<string>({
      sourceIdentity,
      generation: 1,
      frameIndex,
    });
  }
  const lastTargetSyncRef = useRef<{
    sourceIdentity: string;
    frameIndex: number;
    isPlaybackActive: boolean;
    modeKey: string;
    viewportKey: string;
    overlayRevision: number;
  } | null>(null);
  const failedWebGpuGenerationRef = useRef<number | null>(null);
  const failedPlaybackFrame = useRef(false);
  const pendingPlaybackRafRef = useRef<number | null>(null);
  const inFlightRef = useRef<{
    sourceIdentity: string;
    frameIndex: number;
    frameSourceKey: string;
    redraw: boolean;
    done: Promise<void>;
  } | null>(null);
  const webgpuRendererRef = useRef<WebGpuClaheSurfaceRenderer | null>(null);
  const webgl2RendererRef = useRef<WebGl2ClaheFallbackRenderer | null>(null);
  const vectorMaskPassRef = useRef<VectorMaskGpuPass | null>(null);
  const gpuPickerRef = useRef<GpuR32UintPicker | null>(null);
  const vectorPackerRef = useRef<IncrementalVectorScenePacker | null>(null);
  const maskPackerRef = useRef<IncrementalBitMaskPacker | null>(null);
  const lastVideoVecInputRef = useRef<VideoGpuVectorOverlayInput | null>(null);
  const lastVideoMaskInputRef = useRef<VideoGpuMaskOverlayInput | null>(null);
  const lastVideoVecSeedRef = useRef<{ drawRank: number; pickId: number }>({
    drawRank: -1,
    pickId: -1,
  });
  const latestPackedVideoVecsRef = useRef<PackedVectorSceneBuffers | null>(null);
  const latestPackedVideoMasksRef = useRef<PackedBitMaskSceneBuffers | null>(null);
  const latestViewportRef = useRef<{
    sourceIdentity: string;
    frameIndex: number;
    viewport: GpuViewportTransform;
    imageWidth: number;
    imageHeight: number;
  }>({
    sourceIdentity: "",
    frameIndex: -1,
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

  const presentingRef = useRef<VideoGpuPresentation>("none");
  const onPresentingRef = useRef(onPresentingChange);
  onPresentingRef.current = onPresentingChange;
  const publishedPickRevRef = useRef<number | null>(null);
  const onPickControllerRef = useRef(onPickControllerChange);
  onPickControllerRef.current = onPickControllerChange;
  const onPrecisePaintedRef = useRef(onPreciseFramePainted);
  onPrecisePaintedRef.current = onPreciseFramePainted;
  const onFramePresentedRef = useRef(onFramePresented);
  onFramePresentedRef.current = onFramePresented;
  const paintPausedFrameRef = useRef<() => void>(() => {});

  const needsGpuOverlay =
    (mode.kind === "webgpu" || mode.kind === "webgpu-worker") &&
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
    getPausedNativeFrame,
    displayFrame,
    preciseFrameIndex,
    framePresentation,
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

  const clearPickController = useCallback(() => {
    if (publishedPickRevRef.current === null) return;
    publishedPickRevRef.current = null;
    onPickControllerRef.current?.(null);
  }, []);

  const invalidateDirectResidency = useCallback(() => {
    const active = directResidencyRef.current;
    directResidencyMetaRef.current = null;
    if (!active) return;
    active.invalidate();
    if (directResidencyRef.current === active) {
      directResidencyRef.current = null;
    }
  }, []);

  const syncPresentationTarget = useCallback(
    (
      nextSourceIdentity: string,
      nextFrameIndex: number,
      nextPlaybackActive: boolean,
      nextMode: ActiveCanvasMode,
      viewport: GpuViewportTransform,
      effW: number,
      effH: number,
      overlayRevision: number,
    ): PresentationTarget => {
      const presentation = presentationControllerRef.current!;
      const modeKey = videoModeIdentityKey(nextMode);
      const viewportKey = `${viewport.canvasWidth},${viewport.canvasHeight},${viewport.dpr},${viewport.panX},${viewport.panY},${viewport.scale},${effW},${effH}`;
      const prev = lastTargetSyncRef.current;
      let advancedGeneration = false;
      if (!prev) {
        presentation.advanceGeneration({
          sourceIdentity: nextSourceIdentity,
          frameIndex: nextFrameIndex,
          reason: "source-switch",
          overlayRevision,
        });
        advancedGeneration = true;
      } else if (prev.sourceIdentity !== nextSourceIdentity) {
        presentation.advanceGeneration({
          sourceIdentity: nextSourceIdentity,
          frameIndex: nextFrameIndex,
          reason: "source-switch",
          overlayRevision,
        });
        advancedGeneration = true;
      } else if (prev.isPlaybackActive !== nextPlaybackActive) {
        presentation.advanceGeneration({
          sourceIdentity: nextSourceIdentity,
          frameIndex: nextFrameIndex,
          reason: "playback-toggle",
          overlayRevision,
        });
        advancedGeneration = true;
      } else if (prev.frameIndex !== nextFrameIndex) {
        presentation.advanceGeneration({
          sourceIdentity: nextSourceIdentity,
          frameIndex: nextFrameIndex,
          reason: "seek",
          overlayRevision,
        });
        advancedGeneration = true;
      } else if (prev.modeKey !== modeKey) {
        presentation.advanceGeneration({
          sourceIdentity: nextSourceIdentity,
          frameIndex: nextFrameIndex,
          reason: "device-rebuild",
          overlayRevision,
        });
        advancedGeneration = true;
      } else {
        if (prev.viewportKey !== viewportKey) {
          presentation.updateViewport();
        }
        if (prev.overlayRevision !== overlayRevision) {
          presentation.updateOverlay(overlayRevision);
        }
      }
      if (advancedGeneration) {
        invalidateDirectResidency();
        lastConfirmedFramePresentationRef.current = null;
      }
      lastTargetSyncRef.current = {
        sourceIdentity: nextSourceIdentity,
        frameIndex: nextFrameIndex,
        isPlaybackActive: nextPlaybackActive,
        modeKey,
        viewportKey,
        overlayRevision,
      };
      return presentation.getTarget();
    },
    [invalidateDirectResidency],
  );

  const createPickSummary = useCallback(
    (version: PresentationTarget): ConfirmedPickSummary<string> => ({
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
    }),
    [],
  );

  const publishPickController = useCallback((sceneRevision: number) => {
    if (publishedPickRevRef.current === sceneRevision) return;
    publishedPickRevRef.current = sceneRevision;
    const controller: GpuStagePickController = {
      backend: "webgpu",
      sceneRevision,
      async prepareHover(signal) {
        if (signal.aborted || document.hidden || latestRenderStateRef.current.isPlaybackActive) {
          return;
        }
        const workerClient = workerClientRef.current;
        if (workerClient && workerClient.getState() === "ready") {
          const presentation = presentationControllerRef.current;
          if (!presentation || publishedPickRevRef.current !== sceneRevision) return;
          await workerClient.prepareHover(
            presentation.getTarget(),
            latestViewportRef.current.viewport,
            signal,
          );
          return;
        }
        const frame = inFlightRef.current;
        if (frame) await frame.done;
        if (
          signal.aborted ||
          document.hidden ||
          latestRenderStateRef.current.isPlaybackActive ||
          frame?.redraw ||
          inFlightRef.current
        ) {
          return;
        }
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
        if (latestRenderStateRef.current.isPlaybackActive) return null;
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
        const packed = latestPackedVideoVecsRef.current;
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
  }, []);

  const syncViewportForPick = useCallback(
    (
      nextSourceIdentity: string,
      nextFrameIndex: number,
      viewport: GpuViewportTransform,
      effW: number,
      effH: number,
    ): boolean => {
      const prev = latestViewportRef.current;
      const imageSizeChanged = prev.imageWidth !== effW || prev.imageHeight !== effH;
      const changed =
        prev.sourceIdentity !== nextSourceIdentity ||
        prev.frameIndex !== nextFrameIndex ||
        imageSizeChanged ||
        prev.viewport.panX !== viewport.panX ||
        prev.viewport.panY !== viewport.panY ||
        prev.viewport.scale !== viewport.scale ||
        prev.viewport.canvasWidth !== viewport.canvasWidth ||
        prev.viewport.canvasHeight !== viewport.canvasHeight ||
        prev.viewport.dpr !== viewport.dpr;
      if (changed) {
        gpuPickerRef.current?.invalidateHoverCache();
      }
      latestViewportRef.current = {
        sourceIdentity: nextSourceIdentity,
        frameIndex: nextFrameIndex,
        viewport,
        imageWidth: effW,
        imageHeight: effH,
      };
      return imageSizeChanged;
    },
    [],
  );

  const trackGpuSubmission = useCallback(
    (
      session: WorkbenchGpuReadySession,
      submittedSourceIdentity: string,
      submittedFrameIndex: number,
      frameSourceKey: string,
      repaintPausedOnRedraw: boolean,
    ) => {
      const sessionGeneration = session.generation;
      const submitted = {
        sourceIdentity: submittedSourceIdentity,
        frameIndex: submittedFrameIndex,
        frameSourceKey,
        redraw: false,
        done: session.device.queue.onSubmittedWorkDone(),
      };
      inFlightRef.current = submitted;
      void submitted.done.then(
        () => {
          if (inFlightRef.current !== submitted) return;
          inFlightRef.current = null;
          if (
            submitted.redraw &&
            repaintPausedOnRedraw &&
            !latestRenderStateRef.current.isPlaybackActive
          ) {
            paintPausedFrameRef.current();
          }
        },
        () => {
          if (inFlightRef.current !== submitted) return;
          inFlightRef.current = null;
          presentationControllerRef.current?.handleDeviceLoss("webgpu-submit-failed");
          clearPickController();
          failedWebGpuGenerationRef.current = sessionGeneration;
          setSurfaceState((prev) =>
            transitionVideoSurfaceState(
              prev,
              { kind: "webgl2", generation: sessionGeneration },
              true,
            ),
          );
        },
      );
    },
    [clearPickController],
  );

  const syncOverlayForFrame = useCallback(
    (
      effW: number,
      effH: number,
      vecInput: VideoGpuVectorOverlayInput | null,
      maskInput: VideoGpuMaskOverlayInput | null,
      imageSizeChanged: boolean,
    ): VectorMaskGpuPass | null => {
      const pass = vectorMaskPassRef.current;
      if (!pass) return null;
      if (!vecInput && !maskInput) {
        if (
          lastVideoVecInputRef.current !== null ||
          lastVideoMaskInputRef.current !== null ||
          imageSizeChanged
        ) {
          gpuPickerRef.current?.invalidateHoverCache();
        }
        lastVideoVecInputRef.current = null;
        lastVideoMaskInputRef.current = null;
        lastVideoVecSeedRef.current = { drawRank: -1, pickId: -1 };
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
      const prevVecRev = latestPackedVideoVecsRef.current?.revision ?? -1;
      const prevMaskRev = latestPackedVideoMasksRef.current?.revision ?? -1;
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
      const nextVideoVecStartPickId = Math.max(
        vecInput?.startingPickId ?? 1,
        packedMasks?.nextPickId ?? 1,
      );
      const vecUnchanged =
        isSameVideoVectorInput(vecInput, lastVideoVecInputRef.current) &&
        nextVideoVecStartRank === lastVideoVecSeedRef.current.drawRank &&
        nextVideoVecStartPickId === lastVideoVecSeedRef.current.pickId &&
        (vecInput === null || latestPackedVideoVecsRef.current !== null);
      const packedVectors = vecUnchanged
        ? latestPackedVideoVecsRef.current
        : vecInput
          ? vectorPackerRef.current.packVideoScene({
              ...vecInput,
              startingDrawRank: nextVideoVecStartRank,
              startingPickId: nextVideoVecStartPickId,
            })
          : null;
      lastVideoVecInputRef.current = vecInput;
      lastVideoVecSeedRef.current = {
        drawRank: nextVideoVecStartRank,
        pickId: nextVideoVecStartPickId,
      };

      latestPackedVideoMasksRef.current = packedMasks;
      latestPackedVideoVecsRef.current = packedVectors;

      if (
        imageSizeChanged ||
        !maskUnchanged ||
        !vecUnchanged ||
        (packedVectors?.revision ?? -1) !== prevVecRev ||
        (packedMasks?.revision ?? -1) !== prevMaskRev
      ) {
        gpuPickerRef.current?.invalidateHoverCache();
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
    if (presentation === "none") {
      lastConfirmedFramePresentationRef.current = null;
    }
    if (presentingRef.current === presentation) return;
    presentingRef.current = presentation;
    onPresentingRef.current?.(presentation);
  }, []);

  useEffect(() => {
    let cancelled = false;
    let request = 0;
    const selectFallback = () =>
      setSurfaceState((prev) =>
        prev.mode.kind === "webgl2" || prev.mode.kind === "disabled"
          ? prev
          : transitionVideoSurfaceState(prev, {
              kind: "webgl2",
              generation: Math.max(request, prev.canvasKey + 1),
            }),
      );
    if (forceWebGl2Fallback) {
      clearPickController();
      selectFallback();
      return () => {
        cancelled = true;
        clearPickController();
      };
    }

    const syncFromRuntime = async () => {
      const nextRequest = ++request;
      const fallbackReason = runtime.getStatus(true).fallbackReason;
      if (fallbackReason === "webgpu-domain-retirement-pending") {
        return;
      }
      if (fallbackReason !== null) {
        presentationControllerRef.current?.handleDeviceLoss(fallbackReason);
        clearPickController();
        getVideoFrameGpuSink(gpuSinkScopeKey)?.invalidateFrame();
        getDirectVideoRenderChannel(gpuSinkScopeKey)?.invalidateFrame();
        if (presentingRef.current === "webgpu" || presentingRef.current === "webgpu-overlay") {
          updatePresenting("none");
        }
        selectFallback();
        return;
      }
      if (workerEligible) {
        setSurfaceState((prev) =>
          prev.mode.kind === "webgpu-worker"
            ? prev
            : transitionVideoSurfaceState(prev, {
                kind: "webgpu-worker",
                workerEpoch: ++workerEpochRef.current,
              }),
        );
        return;
      }
      const session = await runtime.acquireSession({ domain: "2d-media" });
      if (cancelled || request !== nextRequest) return;
      if (!session || session.generation === failedWebGpuGenerationRef.current) {
        clearPickController();
        selectFallback();
        return;
      }
      if (isSoftwareAdapter(session.adapterInfo)) {
        clearPickController();
        if (needsEnhancement) selectFallback();
        else {
          setSurfaceState((prev) => transitionVideoSurfaceState(prev, { kind: "native" }));
        }
        return;
      }
      setSurfaceState((prev) => transitionVideoSurfaceState(prev, { kind: "webgpu", session }));
    };

    const unsubscribe = runtime.subscribe(() => void syncFromRuntime());
    void syncFromRuntime();
    return () => {
      cancelled = true;
      unsubscribe();
      clearPickController();
    };
  }, [
    clearPickController,
    forceWebGl2Fallback,
    gpuSinkScopeKey,
    needsEnhancement,
    runtime,
    updatePresenting,
    workerEligible,
  ]);

  useLayoutEffect(() => {
    lastVideoVecInputRef.current = null;
    lastVideoMaskInputRef.current = null;
    lastVideoVecSeedRef.current = { drawRank: -1, pickId: -1 };
    latestPackedVideoVecsRef.current = null;
    latestPackedVideoMasksRef.current = null;

    const canvas = canvasRef.current;
    if (!canvas) {
      clearPickController();
      return;
    }

    let unregisterSink: (() => void) | null = null;
    let unregisterDirectChannel: (() => void) | null = null;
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
      lastWorkerOverlaySyncedRevRef.current = -1;
      workerPausedFrameRef.current = null;
      let workerFallbackTriggered = false;
      const fallbackFromWorker = (generationOffset: number, rejectedSoftwareAdapter = false) => {
        if (workerDisposed || workerFallbackTriggered) return;
        workerFallbackTriggered = true;
        invalidateDirectResidency();
        clearPickController();
        updatePresenting("none");
        if (rejectedSoftwareAdapter && !latestRenderStateRef.current.needsEnhancement) {
          setSurfaceState((prev) => transitionVideoSurfaceState(prev, { kind: "native" }));
          return;
        }
        setSurfaceState((prev) =>
          transitionVideoSurfaceState(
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
            setWorkerReadySeq((n) => n + 1);
            paintPausedFrameRef.current();
          },
          onUnavailable: (_reason, rejectedSoftwareAdapter) => {
            fallbackFromWorker(1000, rejectedSoftwareAdapter);
          },
          onStartFailed: () => {
            fallbackFromWorker(2000, false);
          },
          onPresented: (confirmation, meta) => {
            if (workerDisposed) return;
            const cur = latestRenderStateRef.current;
            const presentation = presentationControllerRef.current;
            if (!presentation) return;
            const pausedFrame = workerPausedFrameRef.current;
            const matchesPausedFrame = pausedFrame?.token === confirmation.residentToken;
            if (!meta.overlayOnly && !matchesPausedFrame) {
              const direct = directResidencyRef.current;
              if (
                typeof confirmation.residentToken !== "number" ||
                (direct && direct.frameToken !== confirmation.residentToken)
              ) {
                return;
              }
            }
            const hasOverlay = meta.overlayOnly
              ? Boolean(cur.playbackVectors || cur.playbackMasks)
              : Boolean(cur.videoVectorInput || cur.videoMaskInput);
            const confirmed = presentation.acceptConfirmation(confirmation, {
              pickSummary: hasOverlay ? createPickSummary(confirmation) : null,
            });
            if (!confirmed) return;
            if (!meta.overlayOnly && !matchesPausedFrame) workerPausedFrameRef.current = null;
            const nextPresentation: VideoGpuPresentation = meta.overlayOnly
              ? "webgpu-overlay"
              : "webgpu";
            updatePresenting(nextPresentation);
            if (hasOverlay) {
              publishPickController(confirmation.overlayRevision);
            } else {
              clearPickController();
            }
            if (matchesPausedFrame && !meta.overlayOnly && !cur.isPlaybackActive) {
              pausedFrame.notify();
            }
          },
          onResidentInvalidated: (
            invSourceIdentity,
            residentToken,
            invGeneration,
            invFrameIndex,
          ) => {
            if (workerDisposed) return;
            const meta = directResidencyMetaRef.current;
            const matchesDirect =
              (residentToken === null ||
                residentToken === directResidencyRef.current?.frameToken) &&
              (invGeneration === undefined ||
                (meta !== null &&
                  meta.sourceIdentity === invSourceIdentity &&
                  meta.generation === invGeneration &&
                  (invFrameIndex === undefined || meta.frameIndex === invFrameIndex)));
            if (matchesDirect) {
              invalidateDirectResidency();
            }
            const activeTarget = presentationControllerRef.current?.getTarget();
            const matchesActiveTarget =
              invGeneration === undefined ||
              (activeTarget !== undefined &&
                activeTarget.sourceIdentity === invSourceIdentity &&
                activeTarget.generation === invGeneration);
            if (matchesActiveTarget) {
              workerPausedFrameRef.current = null;
              clearPickController();
              updatePresenting("none");
            }
          },
          onFrameFailed: (failedTarget) => {
            if (workerDisposed) return;
            if (
              presentationControllerRef.current?.getTarget().generation === failedTarget.generation
            ) {
              workerPausedFrameRef.current = null;
            }
            const meta = directResidencyMetaRef.current;
            if (
              meta &&
              meta.sourceIdentity === failedTarget.sourceIdentity &&
              meta.generation === failedTarget.generation &&
              meta.frameIndex === failedTarget.frameIndex
            ) {
              invalidateDirectResidency();
            }
            clearPickController();
          },
          onDeviceLossOrCrash: () => {
            fallbackFromWorker(2000, false);
          },
        },
      });
      activeWorkerClient = client;
      workerClientRef.current = client;

      const channelId = `${gpuSinkScopeKey}:worker:${mode.workerEpoch}`;
      unregisterDirectChannel = registerDirectVideoRenderChannel(gpuSinkScopeKey, {
        channelId,
        attachDecodePort(port) {
          if (workerDisposed || workerClientRef.current !== client) {
            try {
              port.close();
            } catch {
              void 0;
            }
            return false;
          }
          return client.attachDecodePort(port);
        },
        getActiveTarget() {
          const cur = latestRenderStateRef.current;
          const presentation = presentationControllerRef.current;
          if (workerDisposed || cur.isPlaybackActive || !presentation) return null;
          const target = presentation.getTarget();
          return {
            sourceIdentity: target.sourceIdentity,
            generation: target.generation,
            frameIndex: target.frameIndex,
          };
        },
        registerDirectResidency(resFrameIndex, resGeneration, frameToken) {
          const cur = latestRenderStateRef.current;
          const presentation = presentationControllerRef.current;
          if (
            workerDisposed ||
            cur.isPlaybackActive ||
            !presentation ||
            presentation.getTarget().frameIndex !== resFrameIndex ||
            presentation.getTarget().generation !== resGeneration
          ) {
            return null;
          }
          invalidateDirectResidency();
          const activeTarget = presentation.getTarget();
          workerPausedFrameRef.current = null;
          const listeners = new Set<() => void>();
          const residency: VideoFrameGpuResidency = {
            frameToken,
            isCurrent: () => directResidencyRef.current === residency,
            subscribe: (listener) => {
              listeners.add(listener);
              return () => listeners.delete(listener);
            },
            invalidate: () => {
              if (directResidencyRef.current !== residency) return;
              directResidencyRef.current = null;
              directResidencyMetaRef.current = null;
              listeners.forEach((listener) => listener());
              listeners.clear();
            },
          };
          directResidencyRef.current = residency;
          directResidencyMetaRef.current = {
            sourceIdentity: activeTarget.sourceIdentity,
            generation: resGeneration,
            frameIndex: resFrameIndex,
          };
          return residency;
        },
        invalidateFrame() {
          invalidateDirectResidency();
          if (!workerDisposed && client.getState() === "ready") {
            client.invalidateResident(
              latestRenderStateRef.current.sourceIdentity,
              "direct-channel-invalidated",
            );
          }
        },
      });

      void client
        .start({
          canvas,
          domain: "2d-media",
          surfaceKind: "video",
        })
        .then((result) => {
          if (!result.ok) {
            fallbackFromWorker(2000, result.rejectedSoftwareAdapter ?? false);
          }
        });
    } else if (mode.kind === "webgpu") {
      try {
        const renderer = new WebGpuClaheSurfaceRenderer(runtime, mode.session, canvas);
        webgpuRendererRef.current = renderer;
        vectorMaskPassRef.current = new VectorMaskGpuPass(runtime, mode.session);
        gpuPickerRef.current = new GpuR32UintPicker(runtime, mode.session);
        if (!vectorPackerRef.current) {
          vectorPackerRef.current = new IncrementalVectorScenePacker();
        }
        if (!maskPackerRef.current) {
          maskPackerRef.current = new IncrementalBitMaskPacker();
        }
        unregisterRetirement = runtime.registerDomainRetirementHandler?.("2d-media", () => {
          inFlightRef.current = null;
          cancelPendingPlaybackRaf();
          unregisterSink?.();
          unregisterSink = null;
          presentationControllerRef.current?.advanceGeneration({
            sourceIdentity: latestRenderStateRef.current.sourceIdentity,
            frameIndex: latestRenderStateRef.current.frameIndex,
            reason: "domain-switch",
          });
          clearPickController();
          updatePresenting("none");
          gpuPickerRef.current?.dispose();
          gpuPickerRef.current = null;
          vectorMaskPassRef.current?.dispose();
          vectorMaskPassRef.current = null;
          webgpuRendererRef.current?.dispose();
          webgpuRendererRef.current = null;
        });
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
            const viewport: GpuViewportTransform = {
              canvasWidth: cur.canvasWidth,
              canvasHeight: cur.canvasHeight,
              dpr,
              panX: cur.panX,
              panY: cur.panY,
              scale: cur.scale,
            };
            const imageSizeChanged = syncViewportForPick(
              cur.sourceIdentity,
              payload.frameIndex,
              viewport,
              effW,
              effH,
            );
            const overlay = syncOverlayForFrame(
              effW,
              effH,
              cur.videoVectorInput ?? null,
              cur.videoMaskInput ?? null,
              imageSizeChanged,
            );
            const overlayRevision = overlay?.getSceneRevisionKey() ?? 0;
            const targetVersion = syncPresentationTarget(
              cur.sourceIdentity,
              payload.frameIndex,
              false,
              cur.mode,
              viewport,
              effW,
              effH,
              overlayRevision,
            );
            const ok = renderer.renderFrame({
              sourceIdentity: cur.sourceIdentity,
              viewport,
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
            if (ok) {
              trackGpuSubmission(
                mode.session,
                cur.sourceIdentity,
                payload.frameIndex,
                "sink",
                false,
              );
              const confirmed = presentationControllerRef.current!.acceptConfirmation(
                {
                  ...targetVersion,
                  residentToken: frameToken,
                  backend: "webgpu",
                },
                {
                  pickSummary:
                    overlay && (cur.videoVectorInput || cur.videoMaskInput)
                      ? createPickSummary(targetVersion)
                      : null,
                },
              );
              if (confirmed && overlay && (cur.videoVectorInput || cur.videoMaskInput)) {
                publishPickController(overlay.getSceneRevisionKey());
              } else {
                clearPickController();
              }
            } else {
              presentationControllerRef.current?.failTarget(targetVersion, "webgpu-sink-failed");
              clearPickController();
            }
            return ok;
          },
          () => runtime.recordVideoExternalTelemetry({ closed: 1 }),
        );
      } catch {
        presentationControllerRef.current?.handleDeviceLoss("webgpu-surface-init-failed");
        clearPickController();
        failedWebGpuGenerationRef.current = mode.session.generation;
        setSurfaceState((prev) =>
          transitionVideoSurfaceState(
            prev,
            { kind: "webgl2", generation: mode.session.generation },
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
        setSurfaceState((prev) => transitionVideoSurfaceState(prev, { kind: "disabled" }));
      }
    } else {
      clearPickController();
    }

    return () => {
      workerDisposed = true;
      unregisterDirectChannel?.();
      workerPausedFrameRef.current = null;
      invalidateDirectResidency();
      if (activeWorkerClient) {
        if (workerClientRef.current === activeWorkerClient) {
          workerClientRef.current = null;
        }
        void activeWorkerClient.retire("video-underlay-cleanup");
      }
      unregisterRetirement?.();
      inFlightRef.current = null;
      cancelPendingPlaybackRaf();
      unregisterSink?.();
      clearPickController();
      updatePresenting("none");
      gpuPickerRef.current?.dispose();
      gpuPickerRef.current = null;
      vectorMaskPassRef.current?.dispose();
      vectorMaskPassRef.current = null;
      webgpuRendererRef.current?.dispose();
      webgpuRendererRef.current = null;
      webgl2RendererRef.current?.dispose();
      webgl2RendererRef.current = null;
    };
  }, [
    cancelPendingPlaybackRaf,
    canvasKey,
    clearPickController,
    createPickSummary,
    invalidateDirectResidency,
    mode,
    publishPickController,
    renderWorkerFactory,
    runtime,
    sourceIdentity,
    syncOverlayForFrame,
    syncPresentationTarget,
    syncViewportForPick,
    trackGpuSubmission,
    gpuSinkScopeKey,
    updatePresenting,
  ]);

  useLayoutEffect(() => {
    failedPlaybackFrame.current = false;
    if (!isPlaybackActive) return;
    gpuPickerRef.current?.invalidateHoverCache();
    getVideoFrameGpuSink(gpuSinkScopeKey)?.invalidateFrame();
    getDirectVideoRenderChannel(gpuSinkScopeKey)?.invalidateFrame();
  }, [isPlaybackActive, gpuSinkScopeKey, sourceIdentity, mode]);

  useLayoutEffect(() => {
    if (!isPlaybackActive) {
      cancelPendingPlaybackRaf();
      return;
    }
    if (!needsEnhancement && !needsGpuOverlay) {
      cancelPendingPlaybackRaf();
      failedPlaybackFrame.current = false;
      clearPickController();
      updatePresenting("none");
      return;
    }
    if (mode.kind === "webgpu-worker") {
      cancelPendingPlaybackRaf();
      const workerClient = workerClientRef.current;
      if (
        !workerClient ||
        workerClient.getState() !== "ready" ||
        needsEnhancement ||
        !needsGpuOverlay ||
        canvasWidth <= 0 ||
        canvasHeight <= 0 ||
        imageWidth <= 0 ||
        imageHeight <= 0
      ) {
        clearPickController();
        updatePresenting("none");
        return;
      }
      const dpr = resolveDpr(dprOverride);
      const viewport: GpuViewportTransform = {
        canvasWidth,
        canvasHeight,
        dpr,
        panX,
        panY,
        scale,
      };
      const imageSizeChanged = syncViewportForPick(
        sourceIdentity,
        frameIndex,
        viewport,
        imageWidth,
        imageHeight,
      );
      if (!maskPackerRef.current) {
        maskPackerRef.current = new IncrementalBitMaskPacker();
      }
      if (!vectorPackerRef.current) {
        vectorPackerRef.current = new IncrementalVectorScenePacker();
      }
      const maskUnchanged =
        isSameVideoMaskInput(playbackMasks, lastVideoMaskInputRef.current) &&
        (playbackMasks === null || latestPackedVideoMasksRef.current !== null);
      const packedMasks = maskUnchanged
        ? latestPackedVideoMasksRef.current
        : playbackMasks
          ? maskPackerRef.current.packMaskScene({
              ...playbackMasks,
              startingDrawRank: 0,
              startingPickId: 1,
            })
          : null;
      lastVideoMaskInputRef.current = playbackMasks;
      const nextStartRank = packedMasks?.nextDrawRank ?? 0;
      const nextStartPickId = Math.max(
        playbackVectors?.startingPickId ?? 1,
        packedMasks?.nextPickId ?? 1,
      );
      const vecUnchanged =
        isSameVideoVectorInput(playbackVectors, lastVideoVecInputRef.current) &&
        nextStartRank === lastVideoVecSeedRef.current.drawRank &&
        nextStartPickId === lastVideoVecSeedRef.current.pickId &&
        (playbackVectors === null || latestPackedVideoVecsRef.current !== null);
      const packedVectors = vecUnchanged
        ? latestPackedVideoVecsRef.current
        : playbackVectors
          ? vectorPackerRef.current.packVideoScene({
              ...playbackVectors,
              startingDrawRank: nextStartRank,
              startingPickId: nextStartPickId,
            })
          : null;
      lastVideoVecInputRef.current = playbackVectors;
      lastVideoVecSeedRef.current = { drawRank: nextStartRank, pickId: nextStartPickId };
      latestPackedVideoMasksRef.current = packedMasks;
      latestPackedVideoVecsRef.current = packedVectors;
      if (
        imageSizeChanged ||
        !maskUnchanged ||
        !vecUnchanged ||
        workerOverlayRevRef.current === 0
      ) {
        workerOverlayRevRef.current += 1;
      }
      const overlayRev = workerOverlayRevRef.current;
      const targetVersion = syncPresentationTarget(
        sourceIdentity,
        frameIndex,
        true,
        mode,
        viewport,
        imageWidth,
        imageHeight,
        overlayRev,
      );
      workerClient.setTarget({
        target: targetVersion,
        overlayOnly: true,
        smoothing: imageSmoothingEnabled,
        enhanceParams: mediaEnhance,
      });
      workerClient.updateViewport(
        {
          sourceIdentity: targetVersion.sourceIdentity,
          generation: targetVersion.generation,
          viewportRevision: targetVersion.viewportRevision,
          viewport,
          imageWidth,
          imageHeight,
        },
        frameIndex,
      );
      workerClient.syncOverlay({
        target: targetVersion,
        vectors: packedVectors,
        masks: packedMasks,
        imageWidth,
        imageHeight,
      });
      return;
    }
    if (mode.kind !== "webgpu" && mode.kind !== "webgl2") {
      cancelPendingPlaybackRaf();
      clearPickController();
      return;
    }
    if (pendingPlaybackRafRef.current !== null) return;
    pendingPlaybackRafRef.current = window.requestAnimationFrame(() => {
      pendingPlaybackRafRef.current = null;
      const cur = latestRenderStateRef.current;
      if (!cur.isPlaybackActive) return;
      if (!cur.needsEnhancement && !cur.needsGpuOverlay) {
        failedPlaybackFrame.current = false;
        clearPickController();
        updatePresenting("none");
        return;
      }
      if (cur.mode.kind !== "webgpu" && cur.mode.kind !== "webgl2") return;
      const webgpu = webgpuRendererRef.current;
      const webgl2 = webgl2RendererRef.current;
      const vid = cur.videoEl;
      let presentation: VideoGpuPresentation = "none";
      let publishedPlaybackOverlay: VectorMaskGpuPass | null = null;
      if (
        vid &&
        isHtmlVideoReadyForExternalImport(vid) &&
        cur.canvasWidth > 0 &&
        cur.canvasHeight > 0 &&
        cur.imageWidth > 0 &&
        cur.imageHeight > 0
      ) {
        const dpr = resolveDpr(cur.dprOverride);
        const viewport: GpuViewportTransform = {
          canvasWidth: cur.canvasWidth,
          canvasHeight: cur.canvasHeight,
          dpr,
          panX: cur.panX,
          panY: cur.panY,
          scale: cur.scale,
        };
        const imageSizeChanged = syncViewportForPick(
          cur.sourceIdentity,
          cur.frameIndex,
          viewport,
          cur.imageWidth,
          cur.imageHeight,
        );
        if (webgpu && cur.mode.kind === "webgpu") {
          const overlay = syncOverlayForFrame(
            cur.imageWidth,
            cur.imageHeight,
            cur.playbackVectors,
            cur.playbackMasks,
            imageSizeChanged,
          );
          const targetVersion = syncPresentationTarget(
            cur.sourceIdentity,
            cur.frameIndex,
            true,
            cur.mode,
            viewport,
            cur.imageWidth,
            cur.imageHeight,
            overlay?.getSceneRevisionKey() ?? 0,
          );
          if (!cur.needsEnhancement && overlay) {
            if (webgpu.renderFrame({ overlayOnly: true, viewport, vectorMaskOverlay: overlay })) {
              presentation = "webgpu-overlay";
              publishedPlaybackOverlay = overlay;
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
            if (ok) {
              presentation = "webgpu";
              publishedPlaybackOverlay = overlay;
            }
          }
          if (presentation !== "none") {
            trackGpuSubmission(
              cur.mode.session,
              cur.sourceIdentity,
              cur.frameIndex,
              `playback:${cur.frameIndex}`,
              false,
            );
            presentationControllerRef.current!.acceptConfirmation(
              {
                ...targetVersion,
                residentToken: null,
                backend: "webgpu",
              },
              {
                pickSummary:
                  publishedPlaybackOverlay && (cur.playbackVectors || cur.playbackMasks)
                    ? createPickSummary(targetVersion)
                    : null,
              },
            );
          } else {
            presentationControllerRef.current?.failTarget(targetVersion, "webgpu-playback-failed");
          }
        } else if (webgl2) {
          const targetVersion = syncPresentationTarget(
            cur.sourceIdentity,
            cur.frameIndex,
            true,
            cur.mode,
            viewport,
            cur.imageWidth,
            cur.imageHeight,
            0,
          );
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
            presentationControllerRef.current!.acceptConfirmation({
              ...targetVersion,
              residentToken: null,
              backend: "webgl2-media-fallback",
            });
            runtime.recordFrameTelemetry({
              backend: "webgl2-media-fallback",
              mainSubmitMs: performance.now() - t0,
            });
            presentation = "webgl2-media-fallback";
          } else {
            presentationControllerRef.current?.failTarget(targetVersion, "webgl2-playback-failed");
          }
        }
        if (presentation === "none" && failedPlaybackFrame.current) {
          clearPickController();
          if (cur.mode.kind === "webgpu") {
            const failedGeneration = cur.mode.session.generation;
            presentationControllerRef.current?.handleDeviceLoss("webgpu-playback-repeated-failure");
            failedWebGpuGenerationRef.current = failedGeneration;
            setSurfaceState((prev) =>
              transitionVideoSurfaceState(
                prev,
                { kind: "webgl2", generation: failedGeneration },
                true,
              ),
            );
          } else {
            runtime.setFallbackBackend("legacy-canvas2d");
            setSurfaceState((prev) => transitionVideoSurfaceState(prev, { kind: "disabled" }));
          }
        }
        failedPlaybackFrame.current = presentation === "none";
      }
      if (
        (presentation === "webgpu" || presentation === "webgpu-overlay") &&
        publishedPlaybackOverlay &&
        (cur.playbackVectors || cur.playbackMasks)
      ) {
        publishPickController(publishedPlaybackOverlay.getSceneRevisionKey());
      } else {
        clearPickController();
      }
      updatePresenting(presentation);
    });
  }, [
    cancelPendingPlaybackRaf,
    clearPickController,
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
    workerReadySeq,
    createPickSummary,
    publishPickController,
    runtime,
    sourceIdentity,
    syncOverlayForFrame,
    syncPresentationTarget,
    syncViewportForPick,
    trackGpuSubmission,
    updatePresenting,
  ]);

  paintPausedFrameRef.current = () => {
    const cur = latestRenderStateRef.current;
    if (cur.isPlaybackActive) return;

    if (
      cur.canvasWidth <= 0 ||
      cur.canvasHeight <= 0 ||
      cur.imageWidth <= 0 ||
      cur.imageHeight <= 0
    ) {
      clearPickController();
      updatePresenting("none");
      return;
    }

    const dpr = resolveDpr(cur.dprOverride);
    const viewport: GpuViewportTransform = {
      canvasWidth: cur.canvasWidth,
      canvasHeight: cur.canvasHeight,
      dpr,
      panX: cur.panX,
      panY: cur.panY,
      scale: cur.scale,
    };

    const matchedDisplay =
      cur.displayFrame && cur.displayFrame.frameIndex === cur.frameIndex ? cur.displayFrame : null;
    const bitmapSource = matchedDisplay?.bitmap ?? null;
    const residentDisplay =
      matchedDisplay && "gpuResident" in matchedDisplay && matchedDisplay.gpuResident
        ? matchedDisplay
        : null;
    const nativeFrame = matchedDisplay ? null : cur.getPausedNativeFrame(cur.frameIndex);
    const nativeVideo = nativeFrame?.video ?? null;
    const gpuResidentFrame = residentDisplay
      ? {
          frameToken: residentDisplay.residency.frameToken,
          width: residentDisplay.width,
          height: residentDisplay.height,
        }
      : null;

    const frameSourceKey = bitmapSource
      ? `bmp:${cur.frameIndex}`
      : gpuResidentFrame
        ? `resident:${gpuResidentFrame.frameToken}`
        : nativeVideo && nativeFrame
          ? `native:${nativeFrame.ownerEpoch}:${nativeFrame.mediaTime}`
          : "";

    if (
      cur.mode.kind === "webgpu" &&
      frameSourceKey &&
      inFlightRef.current?.sourceIdentity === cur.sourceIdentity &&
      inFlightRef.current.frameIndex === cur.frameIndex &&
      inFlightRef.current.frameSourceKey === frameSourceKey
    ) {
      syncViewportForPick(
        cur.sourceIdentity,
        cur.frameIndex,
        viewport,
        cur.imageWidth,
        cur.imageHeight,
      );
      inFlightRef.current.redraw = true;
      if (
        !isSameVideoVectorInput(cur.videoVectorInput, lastVideoVecInputRef.current) ||
        !isSameVideoMaskInput(cur.videoMaskInput, lastVideoMaskInputRef.current)
      ) {
        clearPickController();
      }
      return;
    }
    inFlightRef.current = null;

    const imageSizeChanged = syncViewportForPick(
      cur.sourceIdentity,
      cur.frameIndex,
      viewport,
      cur.imageWidth,
      cur.imageHeight,
    );

    const notifyPresentedIfApplicable = () => {
      if (matchedDisplay && cur.preciseFrameIndex === cur.frameIndex) {
        onPrecisePaintedRef.current?.(cur.frameIndex);
      }
      if (
        cur.framePresentation?.frameIndex === cur.frameIndex &&
        (residentDisplay
          ? cur.framePresentation.gpuResident && residentDisplay.residency.isCurrent()
          : cur.framePresentation.image === (bitmapSource ?? nativeVideo)) &&
        cur.framePresentation.isCurrent() &&
        lastConfirmedFramePresentationRef.current !== cur.framePresentation
      ) {
        lastConfirmedFramePresentationRef.current = cur.framePresentation;
        onFramePresentedRef.current?.(cur.framePresentation);
      }
    };

    if (cur.mode.kind === "webgpu-worker") {
      const workerClient = workerClientRef.current;
      if (!workerClient || workerClient.getState() !== "ready") {
        return;
      }
      if (!maskPackerRef.current) {
        maskPackerRef.current = new IncrementalBitMaskPacker();
      }
      if (!vectorPackerRef.current) {
        vectorPackerRef.current = new IncrementalVectorScenePacker();
      }
      const maskUnchanged =
        isSameVideoMaskInput(cur.videoMaskInput, lastVideoMaskInputRef.current) &&
        (cur.videoMaskInput === null || latestPackedVideoMasksRef.current !== null);
      const packedMasks = maskUnchanged
        ? latestPackedVideoMasksRef.current
        : cur.videoMaskInput
          ? maskPackerRef.current.packMaskScene({
              ...cur.videoMaskInput,
              startingDrawRank: 0,
              startingPickId: 1,
            })
          : null;
      lastVideoMaskInputRef.current = cur.videoMaskInput;
      const nextStartRank = packedMasks?.nextDrawRank ?? 0;
      const nextStartPickId = Math.max(
        cur.videoVectorInput?.startingPickId ?? 1,
        packedMasks?.nextPickId ?? 1,
      );
      const vecUnchanged =
        isSameVideoVectorInput(cur.videoVectorInput, lastVideoVecInputRef.current) &&
        nextStartRank === lastVideoVecSeedRef.current.drawRank &&
        nextStartPickId === lastVideoVecSeedRef.current.pickId &&
        (cur.videoVectorInput === null || latestPackedVideoVecsRef.current !== null);
      const packedVectors = vecUnchanged
        ? latestPackedVideoVecsRef.current
        : cur.videoVectorInput
          ? vectorPackerRef.current.packVideoScene({
              ...cur.videoVectorInput,
              startingDrawRank: nextStartRank,
              startingPickId: nextStartPickId,
            })
          : null;
      lastVideoVecInputRef.current = cur.videoVectorInput;
      lastVideoVecSeedRef.current = { drawRank: nextStartRank, pickId: nextStartPickId };
      latestPackedVideoMasksRef.current = packedMasks;
      latestPackedVideoVecsRef.current = packedVectors;

      const overlayChanged =
        imageSizeChanged || !maskUnchanged || !vecUnchanged || workerOverlayRevRef.current === 0;
      if (overlayChanged) {
        workerOverlayRevRef.current += 1;
      }
      const overlayRev = workerOverlayRevRef.current;

      const prevTarget = presentationControllerRef.current?.getTarget() ?? null;
      const targetVersion = syncPresentationTarget(
        cur.sourceIdentity,
        cur.frameIndex,
        false,
        cur.mode,
        viewport,
        cur.imageWidth,
        cur.imageHeight,
        overlayRev,
      );
      const genChanged = !prevTarget || prevTarget.generation !== targetVersion.generation;

      workerClient.setTarget({
        target: targetVersion,
        overlayOnly: false,
        smoothing: cur.imageSmoothingEnabled,
        enhanceParams: cur.mediaEnhance,
      });
      workerClient.updateViewport(
        {
          sourceIdentity: targetVersion.sourceIdentity,
          generation: targetVersion.generation,
          viewportRevision: targetVersion.viewportRevision,
          viewport,
          imageWidth: cur.imageWidth,
          imageHeight: cur.imageHeight,
        },
        cur.frameIndex,
      );
      if (genChanged || lastWorkerOverlaySyncedRevRef.current !== overlayRev) {
        lastWorkerOverlaySyncedRevRef.current = overlayRev;
        workerClient.syncOverlay({
          target: targetVersion,
          vectors: packedVectors,
          masks: packedMasks,
          imageWidth: cur.imageWidth,
          imageHeight: cur.imageHeight,
        });
      }

      const presentation = presentationControllerRef.current!;
      const pausedSource = bitmapSource ?? nativeVideo;
      if (residentDisplay && !residentDisplay.residency.isCurrent()) {
        workerPausedFrameRef.current = null;
        presentation.invalidateResident();
        clearPickController();
        updatePresenting("none");
        return;
      }
      if (!residentDisplay && !pausedSource) {
        workerPausedFrameRef.current = null;
        clearPickController();
        updatePresenting("none");
        return;
      }

      const key = `${targetVersion.generation}:${frameSourceKey}`;
      const previous = workerPausedFrameRef.current;
      const sameUpload = previous?.key === key && previous.source === pausedSource;
      const token = residentDisplay
        ? residentDisplay.residency.frameToken
        : sameUpload
          ? previous.token
          : `paused-video:${++workerUploadSeqRef.current}`;
      workerPausedFrameRef.current = {
        key,
        source: pausedSource,
        token,
        notify: notifyPresentedIfApplicable,
      };

      if (presentation.canReuseResidentBase(token)) {
        if (
          presentingRef.current === "webgpu" &&
          presentation.isCacheValidForVersion(targetVersion)
        ) {
          notifyPresentedIfApplicable();
        }
        return;
      }
      clearPickController();
      if (sameUpload || !pausedSource) return;
      void (async () => {
        if (typeof globalThis.createImageBitmap !== "function") return;
        let cloned: ImageBitmap | null = null;
        try {
          cloned = await globalThis.createImageBitmap(pausedSource);
        } catch {
          if (workerPausedFrameRef.current?.token === token) workerPausedFrameRef.current = null;
          return;
        }
        const activeClient = workerClientRef.current;
        const activeTarget = presentationControllerRef.current?.getTarget();
        if (
          workerPausedFrameRef.current?.token !== token ||
          activeClient !== workerClient ||
          !activeClient ||
          activeClient.getState() !== "ready" ||
          !activeTarget ||
          activeTarget.generation !== targetVersion.generation ||
          activeTarget.sourceIdentity !== targetVersion.sourceIdentity ||
          activeTarget.frameIndex !== targetVersion.frameIndex
        ) {
          try {
            cloned.close();
          } catch {
            void 0;
          }
          return;
        }
        activeClient.submitImageFrame({
          sourceIdentity: targetVersion.sourceIdentity,
          generation: targetVersion.generation,
          frameIndex: targetVersion.frameIndex,
          baseImage: cloned,
          imageWidth: cur.imageWidth,
          imageHeight: cur.imageHeight,
          tiles: [],
          rasterFrame: null,
          residentToken: token,
        });
      })();
      return;
    }

    if (
      residentDisplay &&
      (!residentDisplay.residency.isCurrent() ||
        !gpuResidentFrame ||
        !webgpuRendererRef.current?.hasRetainedExternalVideoFrame(
          cur.sourceIdentity,
          gpuResidentFrame.frameToken,
          gpuResidentFrame.width,
          gpuResidentFrame.height,
        ))
    ) {
      presentationControllerRef.current?.invalidateResident();
      clearPickController();
      updatePresenting("none");
      residentDisplay.residency.invalidate();
      return;
    }

    if (cur.mode.kind === "webgpu" && webgpuRendererRef.current) {
      const renderer = webgpuRendererRef.current;
      if (!bitmapSource && !gpuResidentFrame && !nativeVideo) {
        clearPickController();
        updatePresenting("none");
        return;
      }
      const overlay = syncOverlayForFrame(
        cur.imageWidth,
        cur.imageHeight,
        cur.videoVectorInput,
        cur.videoMaskInput,
        imageSizeChanged,
      );
      const targetVersion = syncPresentationTarget(
        cur.sourceIdentity,
        cur.frameIndex,
        false,
        cur.mode,
        viewport,
        cur.imageWidth,
        cur.imageHeight,
        overlay?.getSceneRevisionKey() ?? 0,
      );
      if (
        gpuResidentFrame &&
        presentationControllerRef.current &&
        !presentationControllerRef.current.canReuseResidentBase(gpuResidentFrame.frameToken)
      ) {
        presentationControllerRef.current.invalidateResident();
        clearPickController();
        updatePresenting("none");
        residentDisplay?.residency.invalidate();
        return;
      }
      let ok = false;
      let residentTokenForConfirm: string | number | null = null;
      if (bitmapSource) {
        ok = renderer.renderFrame({
          sourceIdentity: `${cur.sourceIdentity}::bmp:${cur.frameIndex}`,
          baseImageKey: `${cur.sourceIdentity}::g${targetVersion.generation}::f${cur.frameIndex}`,
          viewport,
          baseImage: bitmapSource,
          imageWidth: cur.imageWidth,
          imageHeight: cur.imageHeight,
          tiles: EMPTY_TILES,
          smoothing: cur.imageSmoothingEnabled,
          enhanceParams: cur.mediaEnhance,
          vectorMaskOverlay: overlay,
        });
      } else if (gpuResidentFrame) {
        residentTokenForConfirm = gpuResidentFrame.frameToken;
        ok = renderer.renderFrame({
          sourceIdentity: cur.sourceIdentity,
          viewport,
          baseImage: null,
          retainedExternalFrame: gpuResidentFrame,
          imageWidth: cur.imageWidth,
          imageHeight: cur.imageHeight,
          tiles: EMPTY_TILES,
          smoothing: cur.imageSmoothingEnabled,
          enhanceParams: cur.mediaEnhance,
          vectorMaskOverlay: overlay,
        });
      } else if (nativeVideo && nativeFrame) {
        residentTokenForConfirm = `paused:${nativeFrame.mediaTime}`;
        ok = renderer.renderFrame({
          sourceIdentity: cur.sourceIdentity,
          viewport,
          baseImage: null,
          externalVideo: {
            source: nativeVideo,
            width: nativeVideo.videoWidth,
            height: nativeVideo.videoHeight,
            frameToken: residentTokenForConfirm,
            closeSourceAfterSubmit: false,
          },
          imageWidth: cur.imageWidth,
          imageHeight: cur.imageHeight,
          tiles: EMPTY_TILES,
          smoothing: cur.imageSmoothingEnabled,
          enhanceParams: cur.mediaEnhance,
          vectorMaskOverlay: overlay,
        });
      }

      if (ok) {
        trackGpuSubmission(
          cur.mode.session,
          cur.sourceIdentity,
          cur.frameIndex,
          frameSourceKey,
          true,
        );
        const confirmed = presentationControllerRef.current!.acceptConfirmation(
          {
            ...targetVersion,
            residentToken: residentTokenForConfirm,
            backend: "webgpu",
          },
          {
            pickSummary:
              overlay && (cur.videoVectorInput || cur.videoMaskInput)
                ? createPickSummary(targetVersion)
                : null,
          },
        );
        updatePresenting("webgpu");
        if (confirmed && overlay && (cur.videoVectorInput || cur.videoMaskInput)) {
          publishPickController(overlay.getSceneRevisionKey());
        } else {
          clearPickController();
        }
        if (confirmed) {
          notifyPresentedIfApplicable();
        }
        return;
      }
      presentationControllerRef.current?.failTarget(targetVersion, "webgpu-paused-render-failed");
      clearPickController();
      updatePresenting("none");
      residentDisplay?.residency.invalidate();
      const failedGeneration = cur.mode.session.generation;
      failedWebGpuGenerationRef.current = failedGeneration;
      setSurfaceState((prev) =>
        transitionVideoSurfaceState(prev, { kind: "webgl2", generation: failedGeneration }, true),
      );
      return;
    }

    clearPickController();

    if (cur.mode.kind === "webgl2" && webgl2RendererRef.current) {
      const fallbackImage = bitmapSource ?? nativeVideo;
      if (!fallbackImage) {
        updatePresenting("none");
        return;
      }
      const targetVersion = syncPresentationTarget(
        cur.sourceIdentity,
        cur.frameIndex,
        false,
        cur.mode,
        viewport,
        cur.imageWidth,
        cur.imageHeight,
        0,
      );
      const t0 = performance.now();
      const ok = webgl2RendererRef.current.renderFrame({
        viewport,
        baseImage: fallbackImage,
        imageWidth: cur.imageWidth,
        imageHeight: cur.imageHeight,
        tiles: EMPTY_TILES,
        smoothing: cur.imageSmoothingEnabled,
        enhanceParams: cur.mediaEnhance,
      });
      if (ok) {
        const confirmed = presentationControllerRef.current!.acceptConfirmation({
          ...targetVersion,
          residentToken: null,
          backend: "webgl2-media-fallback",
        });
        runtime.recordFrameTelemetry({
          backend: "webgl2-media-fallback",
          mainSubmitMs: performance.now() - t0,
        });
        updatePresenting("webgl2-media-fallback");
        if (confirmed) {
          notifyPresentedIfApplicable();
        }
        return;
      }
      presentationControllerRef.current?.failTarget(targetVersion, "webgl2-paused-render-failed");
      runtime.setFallbackBackend("legacy-canvas2d");
      updatePresenting("none");
      setSurfaceState((prev) => transitionVideoSurfaceState(prev, { kind: "disabled" }));
      return;
    }

    updatePresenting("none");
  };

  useLayoutEffect(() => {
    paintPausedFrameRef.current();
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
    clearPickController,
    publishPickController,
    syncOverlayForFrame,
    syncViewportForPick,
    trackGpuSubmission,
    updatePresenting,
  ]);

  if (mode.kind === "disabled" && needsEnhancement) {
    return <MediaEnhancementUnavailable />;
  }
  if (mode.kind === "disabled" || mode.kind === "probing" || mode.kind === "native") {
    return null;
  }

  return (
    <canvas
      key={canvasKey}
      ref={canvasRef}
      hidden
      aria-hidden="true"
      data-testid="workbench-video-gpu-underlay"
      data-canvas-key={String(canvasKey)}
      data-gpu-backend={
        mode.kind === "webgpu" || mode.kind === "webgpu-worker" ? "webgpu" : "webgl2-media-fallback"
      }
      data-gpu-thread={mode.kind === "webgpu-worker" ? "worker" : "main"}
      className={className ?? "pointer-events-none absolute inset-0 size-full"}
    />
  );
}

export default VideoGpuUnderlay;
