import {
  DEFAULT_MEDIA_ENHANCE_ADVANCED,
  resolveMediaEnhanceFullParams,
  type MediaEnhanceFullParams,
} from "../stage/shared/mediaImageEnhancer";
import { WebGpuClaheSurfaceRenderer, type WebGpuSurfaceFrame } from "./clahePipeline";
import {
  FramePresentationCompositor,
  formatPresentationVersionKey,
  isSameBaseFrameIdentity,
  isSamePresentationTarget,
  type PresentationTarget,
  type ViewportRevisionEnvelope,
} from "./framePresentationProtocol";
import {
  GpuDeviceSessionCore,
  type GpuCoreReadySession,
  type GpuDeviceNavigatorLike,
  type GpuSessionResourceHost,
} from "./gpuDeviceSessionCore";
import { GpuR32UintPicker, type GpuPickQueryResult } from "./gpuPicker";
import type {
  GpuSurfaceCanvas,
  GpuTileDrawEntry,
  GpuViewportTransform,
  WorkbenchGpuDomain,
} from "./schemas";
import { VectorMaskGpuPass } from "./VectorMaskGpuPass";
import {
  BoundedVideoFrameSlotQueue,
  coalesceViewportEnvelope,
  materializePackedBitMaskBuffers,
  materializePackedVectorBuffers,
  readViewportSeqlock,
  viewportSnapshotToEnvelope,
  type DecodeWorkerToRenderWorkerMessage,
  type MainToRenderWorkerMessage,
  type QueuedDirectVideoFrame,
  type RenderWorkerToDecodeWorkerMessage,
  type RenderWorkerToMainMessage,
  type SerializableWorkerOverlayPayload,
  type SerializableWorkerRasterFrame,
  type SerializableWorkerTileEntry,
  type VideoFrameConsumptionOutcome,
} from "./workbenchRenderWorkerProtocol";

export interface WorkerRendererLike {
  renderFrame(request: WebGpuSurfaceFrame): boolean;
  hasRetainedExternalVideoFrame(
    sourceIdentity: string,
    frameToken: string | number,
    width: number,
    height: number,
  ): boolean;
  dispose(): void;
}

export interface WorkerVectorMaskPassLike {
  syncScene(scene: {
    readonly masks: ReturnType<typeof materializePackedBitMaskBuffers>;
    readonly vectors: ReturnType<typeof materializePackedVectorBuffers>;
    readonly imageWidth: number;
    readonly imageHeight: number;
  }): void;
  hasDrawablePrimitives(): boolean;
  dispose(): void;
}

export interface WorkerPickerLike {
  invalidateHoverCache(): void;
  prepareViewport(pass: VectorMaskGpuPass, viewport: GpuViewportTransform): Promise<void>;
  pickAtScreenPoint(
    pass: VectorMaskGpuPass,
    viewport: GpuViewportTransform,
    cssX: number,
    cssY: number,
  ): Promise<GpuPickQueryResult>;
  dispose(): void;
}

export interface WorkbenchRenderWorkerScope {
  onmessage: ((event: MessageEvent<MainToRenderWorkerMessage>) => void) | null;
  postMessage(message: RenderWorkerToMainMessage, transfer?: Transferable[]): void;
  requestAnimationFrame?: (callback: FrameRequestCallback) => number;
  cancelAnimationFrame?: (handle: number) => void;
}

export interface WorkbenchRenderWorkerHostOptions {
  readonly postMessage: (message: RenderWorkerToMainMessage, transfer?: Transferable[]) => void;
  readonly gpu?: GpuDeviceNavigatorLike | null;
  readonly requestAnimationFrame?: (callback: FrameRequestCallback) => number;
  readonly cancelAnimationFrame?: (handle: number) => void;
  readonly now?: () => number;
  readonly createRenderer?: (
    host: GpuSessionResourceHost,
    session: GpuCoreReadySession,
    canvas: GpuSurfaceCanvas,
  ) => WorkerRendererLike;
  readonly createVectorMaskPass?: (
    host: GpuSessionResourceHost,
    session: GpuCoreReadySession,
  ) => WorkerVectorMaskPassLike;
  readonly createPicker?: (
    host: GpuSessionResourceHost,
    session: GpuCoreReadySession,
  ) => WorkerPickerLike;
}

type StagedDecodedMedia =
  | {
      readonly kind: "video-frame";
      readonly item: QueuedDirectVideoFrame;
    }
  | {
      readonly kind: "image-frame";
      readonly baseImage: ImageBitmap | null;
      readonly tiles: readonly SerializableWorkerTileEntry[];
      readonly rasterFrame: SerializableWorkerRasterFrame | null;
      readonly imageWidth: number;
      readonly imageHeight: number;
    };

type RetainedTileEntry = Omit<SerializableWorkerTileEntry, "image">;

interface RetainedBaseRecord {
  readonly kind: "video" | "image";
  readonly sourceIdentity: string;
  readonly generation: number;
  readonly frameIndex: number;
  readonly residentToken: string | number;
  readonly width: number;
  readonly height: number;
  readonly baseImageKey?: string;
  readonly tiles?: readonly RetainedTileEntry[];
}

const DEFAULT_ENHANCE = resolveMediaEnhanceFullParams("", DEFAULT_MEDIA_ENHANCE_ADVANCED);
const EMPTY_TILES: readonly GpuTileDrawEntry[] = [];

function closeBitmapSafely(bitmap: ImageBitmap | null | undefined): void {
  if (!bitmap) return;
  try {
    bitmap.close();
  } catch {
    void 0;
  }
}

function closeImagePayload(
  baseImage: ImageBitmap | null,
  tiles: readonly SerializableWorkerTileEntry[],
): void {
  closeBitmapSafely(baseImage);
  for (const tile of tiles) {
    closeBitmapSafely(tile.image);
  }
}

function defaultScheduleFrame(callback: FrameRequestCallback): number {
  if (typeof globalThis.requestAnimationFrame === "function") {
    return globalThis.requestAnimationFrame(callback);
  }
  return Number(setTimeout(() => callback(performance.now()), 16));
}

function defaultCancelFrame(handle: number): void {
  if (typeof globalThis.cancelAnimationFrame === "function") {
    globalThis.cancelAnimationFrame(handle);
    return;
  }
  clearTimeout(handle);
}

function formatRenderParamsKey(
  overlayOnly: boolean,
  smoothing: boolean,
  enhance: MediaEnhanceFullParams,
): string {
  return [
    overlayOnly ? "1" : "0",
    smoothing ? "1" : "0",
    enhance.brightness,
    enhance.contrast,
    enhance.gamma,
    enhance.invert ? "1" : "0",
    enhance.clahe.enabled ? "1" : "0",
    enhance.clahe.clipLimit,
    enhance.clahe.tilesX,
    enhance.clahe.tilesY,
    enhance.rawCssFilter,
  ].join("|");
}

export class WorkbenchRenderWorkerHost {
  private readonly postMessage: (
    message: RenderWorkerToMainMessage,
    transfer?: Transferable[],
  ) => void;
  private readonly gpu: GpuDeviceNavigatorLike | null | undefined;
  private readonly scheduleRaf: (callback: FrameRequestCallback) => number;
  private readonly cancelRaf: (handle: number) => void;
  private readonly now: () => number;
  private readonly createRenderer: NonNullable<WorkbenchRenderWorkerHostOptions["createRenderer"]>;
  private readonly createVectorMaskPass: NonNullable<
    WorkbenchRenderWorkerHostOptions["createVectorMaskPass"]
  >;
  private readonly createPicker: NonNullable<WorkbenchRenderWorkerHostOptions["createPicker"]>;

  private sessionCore: GpuDeviceSessionCore | null = null;
  private renderer: WorkerRendererLike | null = null;
  private vectorPass: WorkerVectorMaskPassLike | null = null;
  private picker: WorkerPickerLike | null = null;

  private leaseGeneration = 0;
  private domain: WorkbenchGpuDomain = "2d-media";
  private surfaceKind: "image" | "video" = "image";
  private viewportBuffer: SharedArrayBuffer | null = null;
  private decodePort: MessagePort | null = null;
  private initAbortController: AbortController | null = null;

  private readonly compositor = new FramePresentationCompositor<
    StagedDecodedMedia,
    SerializableWorkerOverlayPayload
  >();
  private readonly videoQueue = new BoundedVideoFrameSlotQueue();

  private activeTarget: PresentationTarget | null = null;
  private overlayOnly = false;
  private smoothing = true;
  private enhanceParams: MediaEnhanceFullParams = DEFAULT_ENHANCE;
  private pendingViewportEnvelope: ViewportRevisionEnvelope | null = null;
  private stagedImageMedia: Extract<StagedDecodedMedia, { kind: "image-frame" }> | null = null;
  private retainedBase: RetainedBaseRecord | null = null;
  private lastUploadedOverlayKey: string | null = null;
  private lastPresentedVersionKey: string | null = null;
  private lastPresentedRenderParamsKey: string | null = null;
  private hasSyncedOverlay = false;
  private nextResidentToken = 0;

  private rafHandle: number | null = null;
  private lastRafMs: number | null = null;
  private lastRafIntervalMs: number | null = null;
  private presentedNewContentFrames = 0;
  private retiring = false;
  private retired = false;
  private ready = false;
  private deviceLost = false;

  constructor(options: WorkbenchRenderWorkerHostOptions) {
    this.postMessage = options.postMessage;
    this.gpu = options.gpu;
    this.scheduleRaf = options.requestAnimationFrame ?? defaultScheduleFrame;
    this.cancelRaf = options.cancelAnimationFrame ?? defaultCancelFrame;
    this.now = options.now ?? (() => performance.now());
    this.createRenderer =
      options.createRenderer ??
      ((host, session, canvas) => new WebGpuClaheSurfaceRenderer(host, session, canvas));
    this.createVectorMaskPass =
      options.createVectorMaskPass ?? ((host, session) => new VectorMaskGpuPass(host, session));
    this.createPicker =
      options.createPicker ?? ((host, session) => new GpuR32UintPicker(host, session));
  }

  handleMessage(message: MainToRenderWorkerMessage): void {
    switch (message.kind) {
      case "init":
        void this.handleInit(message);
        return;
      case "attach-decode-port":
        if (this.isStaleLease(message.leaseGeneration)) {
          this.closePortSafely(message.port);
          return;
        }
        this.attachDecodePort(message.port);
        return;
      case "detach-decode-port":
        if (this.isStaleLease(message.leaseGeneration)) return;
        this.detachDecodePort("port-closed");
        return;
      case "set-target":
        if (this.isStaleLease(message.leaseGeneration)) return;
        this.handleSetTarget(message);
        return;
      case "update-viewport":
        if (this.isStaleLease(message.leaseGeneration)) return;
        this.pendingViewportEnvelope = coalesceViewportEnvelope(
          this.pendingViewportEnvelope,
          message.envelope,
        );
        this.requestRenderTick();
        return;
      case "sync-overlay":
        if (this.isStaleLease(message.leaseGeneration)) return;
        if (this.compositor.stageOverlay(message.envelope)) {
          this.hasSyncedOverlay = false;
          this.requestRenderTick();
        }
        return;
      case "submit-image-frame":
        this.handleSubmitImageFrame(message);
        return;
      case "invalidate-resident":
        if (this.isStaleLease(message.leaseGeneration)) return;
        this.handleInvalidateResident(message.sourceIdentity);
        return;
      case "prepare-hover":
        if (this.isStaleLease(message.leaseGeneration)) {
          this.postMessage({
            kind: "hover-prepared",
            leaseGeneration: message.leaseGeneration,
            requestId: message.requestId,
            ok: false,
          });
          return;
        }
        void this.handlePrepareHover(message);
        return;
      case "probe-hover":
        if (this.isStaleLease(message.leaseGeneration)) {
          this.postMessage({
            kind: "hover-probed",
            leaseGeneration: message.leaseGeneration,
            requestId: message.requestId,
            annotationId: null,
            rawPickId: 0,
            latencyMs: 0,
          });
          return;
        }
        void this.handleProbeHover(message);
        return;
      case "retire":
        this.handleRetire(message.leaseGeneration, message.reason);
        return;
      default: {
        const exhaustive: never = message;
        void exhaustive;
      }
    }
  }

  private isStaleLease(leaseGeneration: number): boolean {
    return (
      this.retiring ||
      this.retired ||
      this.deviceLost ||
      this.leaseGeneration === 0 ||
      leaseGeneration !== this.leaseGeneration
    );
  }

  private async handleInit(
    message: Extract<MainToRenderWorkerMessage, { kind: "init" }>,
  ): Promise<void> {
    if (this.retiring || this.retired) {
      if (message.decodePort) this.closePortSafely(message.decodePort);
      return;
    }

    this.leaseGeneration = message.leaseGeneration;
    this.domain = message.domain;
    this.surfaceKind = message.surfaceKind;
    this.viewportBuffer = message.viewportBuffer;
    this.deviceLost = false;
    this.ready = false;
    this.presentedNewContentFrames = 0;
    this.lastPresentedVersionKey = null;
    this.lastPresentedRenderParamsKey = null;
    this.lastUploadedOverlayKey = null;

    if (message.decodePort) {
      this.attachDecodePort(message.decodePort);
    }

    const core = new GpuDeviceSessionCore({
      gpu: this.gpu,
      onDeviceLost: (event) => {
        if (this.retiring || this.retired) return;
        this.handleDeviceLoss(event.reason);
      },
    });
    this.sessionCore = core;
    const abortController = new AbortController();
    this.initAbortController = abortController;

    const outcome = await core.acquireStandaloneSession(abortController.signal);
    if (this.retiring || this.retired || this.sessionCore !== core) {
      core.dispose();
      return;
    }

    if (outcome.kind === "aborted") {
      core.dispose();
      return;
    }

    if (outcome.kind === "unavailable" || outcome.kind === "failed") {
      core.dispose();
      this.sessionCore = null;
      this.postMessage({
        kind: "unavailable",
        leaseGeneration: this.leaseGeneration,
        reason: outcome.reason,
        rejectedSoftwareAdapter:
          outcome.kind === "unavailable" ? outcome.rejectedSoftwareAdapter : false,
      });
      return;
    }

    try {
      this.renderer = this.createRenderer(core, outcome.session, message.canvas);
      this.vectorPass = this.createVectorMaskPass(core, outcome.session);
      this.picker = this.createPicker(core, outcome.session);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.handleDeviceLoss(`webgpu-worker-surface-init-failed: ${reason}`);
      return;
    }

    this.ready = true;
    this.postMessage({
      kind: "ready",
      leaseGeneration: this.leaseGeneration,
      adapterInfo: outcome.session.adapterInfo,
      hasTimestampQuery: outcome.session.hasTimestampQuery,
      preferredFormat: outcome.session.preferredFormat,
      viewportTransport: this.viewportBuffer ? "shared-array-buffer" : "post-message",
    });
    this.emitFlowCredit();
    this.requestRenderTick();
  }

  private closePortSafely(port: MessagePort | null): void {
    if (!port) return;
    try {
      port.onmessage = null;
      port.onmessageerror = null;
      port.close();
    } catch {
      void 0;
    }
  }

  private postToDecodePort(message: RenderWorkerToDecodeWorkerMessage): void {
    const port = this.decodePort;
    if (!port) return;
    try {
      port.postMessage(message);
    } catch {
      void 0;
    }
  }

  private emitFlowCredit(): void {
    if (!this.decodePort || this.retiring || this.retired || this.deviceLost) return;
    this.postToDecodePort({
      kind: "flow-credit",
      availableSlots: this.videoQueue.getAvailableSlots(),
      activeGeneration: this.activeTarget?.generation ?? 0,
      activeSourceIdentity: this.activeTarget?.sourceIdentity ?? "",
    });
  }

  private attachDecodePort(port: MessagePort): void {
    if (this.decodePort && this.decodePort !== port) {
      this.detachDecodePort("port-closed");
    }
    this.decodePort = port;
    port.onmessage = (event: MessageEvent<DecodeWorkerToRenderWorkerMessage>) => {
      this.handleDecodePortMessage(event.data);
    };
    port.onmessageerror = () => {
      this.detachDecodePort("port-closed");
    };
    if (typeof port.start === "function") {
      port.start();
    }
    this.emitFlowCredit();
  }

  private detachDecodePort(reason: "port-closed" | "retiring"): void {
    const port = this.decodePort;
    const droppedIds = this.videoQueue.drainAndClose(reason, reason === "retiring");
    if (port) {
      for (const requestId of droppedIds) {
        this.postToDecodePort({
          kind: "frame-consumed",
          requestId,
          generation: this.activeTarget?.generation ?? 0,
          frameIndex: this.activeTarget?.frameIndex ?? 0,
          outcome: reason,
        });
      }
    }
    this.decodePort = null;
    this.closePortSafely(port);
  }

  private handleDecodePortMessage(message: DecodeWorkerToRenderWorkerMessage): void {
    if (message.kind === "cancel-target") {
      const cancelledIds = this.videoQueue.cancelMatching(
        message.sourceIdentity,
        message.generation,
      );
      for (const requestId of cancelledIds) {
        this.postToDecodePort({
          kind: "frame-consumed",
          requestId,
          generation: message.generation,
          frameIndex: this.activeTarget?.frameIndex ?? 0,
          outcome: "cancelled",
        });
      }
      this.emitFlowCredit();
      return;
    }

    const item: QueuedDirectVideoFrame = {
      requestId: message.requestId,
      sourceIdentity: message.sourceIdentity,
      generation: message.generation,
      frameIndex: message.frameIndex,
      width: message.width,
      height: message.height,
      videoFrame: message.videoFrame,
    };

    if (this.retiring || this.retired || this.deviceLost) {
      this.videoQueue.enqueue(item);
      this.postToDecodePort({
        kind: "frame-consumed",
        requestId: item.requestId,
        generation: item.generation,
        frameIndex: item.frameIndex,
        outcome: this.deviceLost ? "render-error" : "retiring",
      });
      return;
    }

    const result = this.videoQueue.enqueue(item);
    if (result.supersededRequestId !== null) {
      this.postToDecodePort({
        kind: "frame-consumed",
        requestId: result.supersededRequestId,
        generation: item.generation,
        frameIndex: item.frameIndex,
        outcome: "superseded",
      });
    }
    if (!result.accepted) {
      this.postToDecodePort({
        kind: "frame-consumed",
        requestId: item.requestId,
        generation: item.generation,
        frameIndex: item.frameIndex,
        outcome: result.outcome === "dropped-retiring" ? "retiring" : "stale",
      });
    }
    this.emitFlowCredit();
    if (result.accepted) {
      this.requestRenderTick();
    }
  }

  private handleSetTarget(
    message: Extract<MainToRenderWorkerMessage, { kind: "set-target" }>,
  ): void {
    const prevTarget = this.activeTarget;
    const baseChanged = !isSameBaseFrameIdentity(prevTarget, message.target);
    this.activeTarget = message.target;
    this.overlayOnly = message.overlayOnly;
    this.smoothing = message.smoothing;
    this.enhanceParams = message.enhanceParams;
    this.compositor.setTarget(message.target);

    const droppedPending = this.videoQueue.setActiveTarget(
      message.target.sourceIdentity,
      message.target.generation,
    );
    if (droppedPending) {
      this.postToDecodePort({
        kind: "frame-consumed",
        requestId: droppedPending.requestId,
        generation: droppedPending.generation,
        frameIndex: droppedPending.frameIndex,
        outcome: "stale",
      });
      this.emitFlowCredit();
    }

    if (baseChanged) {
      this.releaseStagedImageMedia();
      if (!isSameBaseFrameIdentity(this.compositor.getResidentBase(), message.target)) {
        const dropped = this.retainedBase;
        this.retainedBase = null;
        if (dropped) {
          this.postMessage({
            kind: "resident-invalidated",
            leaseGeneration: this.leaseGeneration,
            sourceIdentity: dropped.sourceIdentity,
            residentToken: dropped.residentToken,
            generation: dropped.generation,
            frameIndex: dropped.frameIndex,
          });
        }
      }
      this.picker?.invalidateHoverCache();
    }
    this.requestRenderTick();
  }

  private handleSubmitImageFrame(
    message: Extract<MainToRenderWorkerMessage, { kind: "submit-image-frame" }>,
  ): void {
    if (this.isStaleLease(message.leaseGeneration) || !this.activeTarget) {
      closeImagePayload(message.baseImage, message.tiles);
      return;
    }
    if (
      message.sourceIdentity !== this.activeTarget.sourceIdentity ||
      message.generation !== this.activeTarget.generation ||
      message.frameIndex !== this.activeTarget.frameIndex
    ) {
      closeImagePayload(message.baseImage, message.tiles);
      return;
    }

    this.releaseStagedImageMedia();
    const media: Extract<StagedDecodedMedia, { kind: "image-frame" }> = {
      kind: "image-frame",
      baseImage: message.baseImage,
      tiles: message.tiles,
      rasterFrame: message.rasterFrame,
      imageWidth: message.imageWidth,
      imageHeight: message.imageHeight,
    };
    const staged = this.compositor.stageDecodedFrame({
      sourceIdentity: message.sourceIdentity,
      generation: message.generation,
      frameIndex: message.frameIndex,
      width: message.imageWidth,
      height: message.imageHeight,
      source: media,
      residentToken: message.residentToken,
    });
    if (!staged) {
      closeImagePayload(message.baseImage, message.tiles);
      return;
    }
    this.stagedImageMedia = media;
    this.requestRenderTick();
  }

  private releaseStagedImageMedia(): void {
    if (!this.stagedImageMedia) return;
    closeImagePayload(this.stagedImageMedia.baseImage, this.stagedImageMedia.tiles);
    this.stagedImageMedia = null;
  }

  private handleInvalidateResident(sourceIdentity: string): void {
    const prevRetained = this.retainedBase;
    const prevToken = prevRetained?.residentToken ?? null;
    this.retainedBase = null;
    this.releaseStagedImageMedia();
    this.compositor.invalidateResident();
    this.lastPresentedVersionKey = null;
    this.lastPresentedRenderParamsKey = null;
    this.picker?.invalidateHoverCache();
    this.postMessage({
      kind: "resident-invalidated",
      leaseGeneration: this.leaseGeneration,
      sourceIdentity,
      residentToken: prevToken,
      generation: prevRetained?.generation,
      frameIndex: prevRetained?.frameIndex,
    });
  }

  private async handlePrepareHover(
    message: Extract<MainToRenderWorkerMessage, { kind: "prepare-hover" }>,
  ): Promise<void> {
    const picker = this.picker;
    const pass = this.vectorPass;
    if (
      !this.ready ||
      !picker ||
      !pass ||
      !isSamePresentationTarget(this.activeTarget, message.target)
    ) {
      this.postMessage({
        kind: "hover-prepared",
        leaseGeneration: this.leaseGeneration,
        requestId: message.requestId,
        ok: false,
      });
      return;
    }
    try {
      await picker.prepareViewport(pass as unknown as VectorMaskGpuPass, message.viewport);
      const stillValid =
        !this.retiring &&
        !this.retired &&
        !this.deviceLost &&
        isSamePresentationTarget(this.activeTarget, message.target);
      this.postMessage({
        kind: "hover-prepared",
        leaseGeneration: this.leaseGeneration,
        requestId: message.requestId,
        ok: stillValid,
      });
    } catch {
      this.postMessage({
        kind: "hover-prepared",
        leaseGeneration: this.leaseGeneration,
        requestId: message.requestId,
        ok: false,
      });
    }
  }

  private async handleProbeHover(
    message: Extract<MainToRenderWorkerMessage, { kind: "probe-hover" }>,
  ): Promise<void> {
    const picker = this.picker;
    const pass = this.vectorPass;
    if (
      !this.ready ||
      !picker ||
      !pass ||
      !pass.hasDrawablePrimitives() ||
      !isSamePresentationTarget(this.activeTarget, message.target)
    ) {
      this.postMessage({
        kind: "hover-probed",
        leaseGeneration: this.leaseGeneration,
        requestId: message.requestId,
        annotationId: null,
        rawPickId: 0,
        latencyMs: 0,
      });
      return;
    }
    try {
      const result = await picker.pickAtScreenPoint(
        pass as unknown as VectorMaskGpuPass,
        message.viewport,
        message.cssX,
        message.cssY,
      );
      const stillValid =
        !this.retiring &&
        !this.retired &&
        !this.deviceLost &&
        isSamePresentationTarget(this.activeTarget, message.target);
      this.postMessage({
        kind: "hover-probed",
        leaseGeneration: this.leaseGeneration,
        requestId: message.requestId,
        annotationId: stillValid ? result.annotationId : null,
        rawPickId: stillValid ? result.rawPickId : 0,
        latencyMs: result.latencyMs,
      });
    } catch {
      this.postMessage({
        kind: "hover-probed",
        leaseGeneration: this.leaseGeneration,
        requestId: message.requestId,
        annotationId: null,
        rawPickId: 0,
        latencyMs: 0,
      });
    }
  }

  private requestRenderTick(): void {
    if (!this.ready || this.retiring || this.retired || this.deviceLost) return;
    if (this.rafHandle !== null) return;
    this.rafHandle = this.scheduleRaf((timestamp) => {
      this.rafHandle = null;
      this.tickRender(timestamp);
    });
  }

  private cancelScheduledRaf(): void {
    if (this.rafHandle === null) return;
    const handle = this.rafHandle;
    this.rafHandle = null;
    this.cancelRaf(handle);
  }

  private stageLatestViewport(): void {
    const target = this.activeTarget;
    if (!target) return;

    if (this.viewportBuffer) {
      const snapshot = readViewportSeqlock(this.viewportBuffer);
      if (snapshot && snapshot.generation === target.generation) {
        const envelope = viewportSnapshotToEnvelope(target.sourceIdentity, snapshot);
        if (this.compositor.stageViewport(envelope)) {
          this.picker?.invalidateHoverCache();
        }
      }
    }

    if (this.pendingViewportEnvelope) {
      const envelope = this.pendingViewportEnvelope;
      this.pendingViewportEnvelope = null;
      if (this.compositor.stageViewport(envelope)) {
        this.picker?.invalidateHoverCache();
      }
    }
  }

  private syncOverlayIntoPass(
    target: PresentationTarget,
    payload: SerializableWorkerOverlayPayload,
  ): VectorMaskGpuPass | null {
    const pass = this.vectorPass;
    if (!pass) return null;
    const overlayKey = `${target.sourceIdentity}|g${target.generation}|f${target.frameIndex}|o${target.overlayRevision}|${payload.imageWidth}x${payload.imageHeight}`;
    if (!this.hasSyncedOverlay || this.lastUploadedOverlayKey !== overlayKey) {
      pass.syncScene({
        masks: materializePackedBitMaskBuffers(payload.masks),
        vectors: materializePackedVectorBuffers(payload.vectors),
        imageWidth: payload.imageWidth,
        imageHeight: payload.imageHeight,
      });
      this.lastUploadedOverlayKey = overlayKey;
      this.hasSyncedOverlay = true;
      this.picker?.invalidateHoverCache();
    }
    return payload.vectors || payload.masks ? (pass as unknown as VectorMaskGpuPass) : null;
  }

  private promotePendingVideoFrameForActiveTarget(): QueuedDirectVideoFrame | null {
    const target = this.activeTarget;
    if (!target) return null;
    while (!this.videoQueue.hasInFlight() && this.videoQueue.hasPending()) {
      const candidate = this.videoQueue.promoteNextForSubmit();
      if (!candidate) return null;
      if (
        candidate.sourceIdentity !== target.sourceIdentity ||
        candidate.generation !== target.generation ||
        candidate.frameIndex !== target.frameIndex
      ) {
        this.videoQueue.completeInFlight(candidate.requestId, "stale");
        this.postToDecodePort({
          kind: "frame-consumed",
          requestId: candidate.requestId,
          generation: candidate.generation,
          frameIndex: candidate.frameIndex,
          outcome: "stale",
        });
        this.emitFlowCredit();
        continue;
      }
      return candidate;
    }
    return null;
  }

  tickRender(nowMs = this.now()): void {
    if (!this.ready || this.retiring || this.retired || this.deviceLost) return;
    if (this.lastRafMs !== null) {
      this.lastRafIntervalMs = Math.max(0, nowMs - this.lastRafMs);
    }
    this.lastRafMs = nowMs;

    const renderer = this.renderer;
    const target = this.activeTarget;
    if (!renderer || !target) return;

    this.stageLatestViewport();

    if (this.overlayOnly) {
      this.renderOverlayOnlyTick(renderer, target, nowMs);
      return;
    }

    const promotedVideo = this.promotePendingVideoFrameForActiveTarget();
    if (promotedVideo) {
      const staged = this.compositor.stageDecodedFrame({
        sourceIdentity: promotedVideo.sourceIdentity,
        generation: promotedVideo.generation,
        frameIndex: promotedVideo.frameIndex,
        width: promotedVideo.width,
        height: promotedVideo.height,
        source: { kind: "video-frame", item: promotedVideo },
        residentToken: promotedVideo.requestId,
      });
      if (!staged) {
        this.videoQueue.completeInFlight(promotedVideo.requestId, "stale");
        this.postToDecodePort({
          kind: "frame-consumed",
          requestId: promotedVideo.requestId,
          generation: promotedVideo.generation,
          frameIndex: promotedVideo.frameIndex,
          outcome: "stale",
        });
        this.emitFlowCredit();
      }
    }

    const bundle = this.compositor.resolveMatchedBundle();
    if (!bundle) {
      if (promotedVideo) {
        this.videoQueue.completeInFlight(promotedVideo.requestId, "stale");
        this.postToDecodePort({
          kind: "frame-consumed",
          requestId: promotedVideo.requestId,
          generation: promotedVideo.generation,
          frameIndex: promotedVideo.frameIndex,
          outcome: "stale",
        });
        this.emitFlowCredit();
      }
      return;
    }

    const versionKey = formatPresentationVersionKey(bundle.target);
    const renderParamsKey = formatRenderParamsKey(
      this.overlayOnly,
      this.smoothing,
      this.enhanceParams,
    );
    if (
      bundle.base.kind === "resident" &&
      this.lastPresentedVersionKey === versionKey &&
      this.lastPresentedRenderParamsKey === renderParamsKey
    ) {
      return;
    }

    const overlayPass = this.syncOverlayIntoPass(bundle.target, bundle.overlay.payload);
    const submitStart = this.now();
    let videoOutcome: VideoFrameConsumptionOutcome | null = null;
    let videoConsumedItem: QueuedDirectVideoFrame | null = null;
    let evictedResident: RetainedBaseRecord | null = null;

    const confirmation = this.compositor.trySubmit((matched) => {
      if (matched.base.kind === "decoded") {
        const media = matched.base.frame.source;
        if (!media) {
          return { ok: false, residentToken: null, backend: "webgpu" };
        }
        if (media.kind === "video-frame") {
          videoConsumedItem = media.item;
          const token = media.item.requestId;
          let ok = false;
          try {
            ok = renderer.renderFrame({
              sourceIdentity: matched.target.sourceIdentity,
              viewport: matched.viewport.viewport,
              baseImage: null,
              externalVideo: {
                source: media.item.videoFrame,
                width: media.item.width,
                height: media.item.height,
                frameToken: token,
                closeSourceAfterSubmit: false,
                retainFrame: true,
              },
              imageWidth: matched.viewport.imageWidth,
              imageHeight: matched.viewport.imageHeight,
              tiles: EMPTY_TILES,
              smoothing: this.smoothing,
              enhanceParams: this.enhanceParams,
              vectorMaskOverlay: overlayPass,
            });
          } catch {
            ok = false;
          } finally {
            videoOutcome = ok ? "presented" : "render-error";
            this.videoQueue.completeInFlight(
              media.item.requestId,
              ok ? "presented" : "render-error",
            );
          }
          if (ok) {
            this.retainedBase = {
              kind: "video",
              sourceIdentity: matched.target.sourceIdentity,
              generation: matched.target.generation,
              frameIndex: matched.target.frameIndex,
              residentToken: token,
              width: media.item.width,
              height: media.item.height,
            };
          }
          return {
            ok,
            residentToken: ok ? token : null,
            backend: "webgpu",
            presentedAtMs: this.now(),
          };
        }

        const token = matched.base.frame.residentToken ?? `worker-img-${++this.nextResidentToken}`;
        const baseImageKey = `${matched.target.sourceIdentity}::g${matched.target.generation}::f${matched.target.frameIndex}`;
        const retainedTiles: RetainedTileEntry[] = media.tiles.map(
          ({ key, decodedWidth, decodedHeight, crop, world }) => ({
            key,
            decodedWidth,
            decodedHeight,
            crop,
            world,
          }),
        );
        let ok = false;
        try {
          ok = renderer.renderFrame({
            sourceIdentity: matched.target.sourceIdentity,
            baseImageKey,
            viewport: matched.viewport.viewport,
            baseImage: media.baseImage,
            rasterFrame: media.rasterFrame,
            imageWidth: matched.viewport.imageWidth,
            imageHeight: matched.viewport.imageHeight,
            tiles: media.tiles as readonly GpuTileDrawEntry[],
            smoothing: this.smoothing,
            enhanceParams: this.enhanceParams,
            vectorMaskOverlay: overlayPass,
          });
        } catch {
          ok = false;
        } finally {
          if (this.stagedImageMedia === media) {
            this.stagedImageMedia = null;
          }
          closeImagePayload(media.baseImage, media.tiles);
        }
        if (ok) {
          this.retainedBase = {
            kind: "image",
            sourceIdentity: matched.target.sourceIdentity,
            generation: matched.target.generation,
            frameIndex: matched.target.frameIndex,
            residentToken: token,
            width: matched.viewport.imageWidth,
            height: matched.viewport.imageHeight,
            baseImageKey,
            tiles: retainedTiles,
          };
        }
        return {
          ok,
          residentToken: ok ? token : null,
          backend: "webgpu",
          presentedAtMs: this.now(),
        };
      }

      const retained = this.retainedBase;
      if (
        !retained ||
        retained.sourceIdentity !== matched.target.sourceIdentity ||
        retained.residentToken !== matched.base.residentToken
      ) {
        return { ok: false, residentToken: null, backend: "webgpu" };
      }

      if (retained.kind === "video") {
        if (
          !renderer.hasRetainedExternalVideoFrame(
            retained.sourceIdentity,
            retained.residentToken,
            retained.width,
            retained.height,
          )
        ) {
          evictedResident = retained;
          this.retainedBase = null;
          this.compositor.invalidateResident();
          this.lastPresentedVersionKey = null;
          this.lastPresentedRenderParamsKey = null;
          return { ok: false, residentToken: null, backend: "webgpu" };
        }
        let ok = false;
        try {
          ok = renderer.renderFrame({
            sourceIdentity: matched.target.sourceIdentity,
            viewport: matched.viewport.viewport,
            baseImage: null,
            retainedExternalFrame: {
              frameToken: retained.residentToken,
              width: retained.width,
              height: retained.height,
            },
            imageWidth: matched.viewport.imageWidth,
            imageHeight: matched.viewport.imageHeight,
            tiles: EMPTY_TILES,
            smoothing: this.smoothing,
            enhanceParams: this.enhanceParams,
            vectorMaskOverlay: overlayPass,
          });
        } catch {
          ok = false;
        }
        if (!ok) {
          evictedResident = retained;
          this.retainedBase = null;
          this.compositor.invalidateResident();
          this.lastPresentedVersionKey = null;
          this.lastPresentedRenderParamsKey = null;
        }
        return {
          ok,
          residentToken: ok ? retained.residentToken : null,
          backend: "webgpu",
          presentedAtMs: this.now(),
        };
      }

      let ok = false;
      try {
        ok = renderer.renderFrame({
          sourceIdentity: matched.target.sourceIdentity,
          baseImageKey: retained.baseImageKey,
          viewport: matched.viewport.viewport,
          baseImage: null,
          retainBaseTexture: true,
          imageWidth: matched.viewport.imageWidth,
          imageHeight: matched.viewport.imageHeight,
          tiles: retained.tiles ?? EMPTY_TILES,
          smoothing: this.smoothing,
          enhanceParams: this.enhanceParams,
          vectorMaskOverlay: overlayPass,
        });
      } catch {
        ok = false;
      }
      if (!ok) {
        evictedResident = retained;
        this.retainedBase = null;
        this.compositor.invalidateResident();
        this.lastPresentedVersionKey = null;
        this.lastPresentedRenderParamsKey = null;
      }
      return {
        ok,
        residentToken: ok ? retained.residentToken : null,
        backend: "webgpu",
        presentedAtMs: this.now(),
      };
    });

    const consumedItem = videoConsumedItem as QueuedDirectVideoFrame | null;
    if (consumedItem && videoOutcome) {
      this.postToDecodePort({
        kind: "frame-consumed",
        requestId: consumedItem.requestId,
        generation: consumedItem.generation,
        frameIndex: consumedItem.frameIndex,
        outcome: videoOutcome,
      });
      this.emitFlowCredit();
    }

    const submitMs = Math.max(0, this.now() - submitStart);
    if (confirmation) {
      this.lastPresentedVersionKey = formatPresentationVersionKey(confirmation);
      this.lastPresentedRenderParamsKey = renderParamsKey;
      this.presentedNewContentFrames += 1;
      const accounting = this.sessionCore?.getAccountingSnapshot(this.domain, this.leaseGeneration);
      this.postMessage({
        kind: "presented",
        leaseGeneration: this.leaseGeneration,
        confirmation,
        mainSubmitMs: submitMs,
        gpuPassMs: accounting?.lastGpuPassMs ?? null,
        overlayOnly: false,
        allocatedVramBytes: accounting?.allocatedVramBytes ?? 0,
        presentedNewContentFrames: this.presentedNewContentFrames,
        rafIntervalMs: this.lastRafIntervalMs,
      });
    } else if (!this.retiring && !this.deviceLost) {
      const evicted = evictedResident as RetainedBaseRecord | null;
      if (evicted) {
        this.postMessage({
          kind: "resident-invalidated",
          leaseGeneration: this.leaseGeneration,
          sourceIdentity: evicted.sourceIdentity,
          residentToken: evicted.residentToken,
          generation: evicted.generation,
          frameIndex: evicted.frameIndex,
        });
      } else {
        this.postMessage({
          kind: "frame-failed",
          leaseGeneration: this.leaseGeneration,
          target: bundle.target,
          reason: "webgpu-worker-render-failed",
        });
      }
    }

    if (this.videoQueue.hasPending() && !this.videoQueue.hasInFlight()) {
      this.requestRenderTick();
    }
  }

  private renderOverlayOnlyTick(
    renderer: WorkerRendererLike,
    target: PresentationTarget,
    nowMs: number,
  ): void {
    const versionKey = `${formatPresentationVersionKey(target)}|overlay-only`;
    if (this.lastPresentedVersionKey === versionKey) return;

    const syntheticResidentToken = `overlay-only:${target.generation}`;
    this.compositor.stageDecodedFrame({
      sourceIdentity: target.sourceIdentity,
      generation: target.generation,
      frameIndex: target.frameIndex,
      width: 1,
      height: 1,
      source: null,
      residentToken: syntheticResidentToken,
    });
    const bundle = this.compositor.resolveMatchedBundle();
    if (!bundle) return;

    const overlayPass = this.syncOverlayIntoPass(bundle.target, bundle.overlay.payload);
    if (!overlayPass) return;

    const submitStart = this.now();
    const confirmation = this.compositor.trySubmit((matched) => {
      let ok = false;
      try {
        ok = renderer.renderFrame({
          overlayOnly: true,
          viewport: matched.viewport.viewport,
          vectorMaskOverlay: overlayPass,
        });
      } catch {
        ok = false;
      }
      return {
        ok,
        residentToken: null,
        backend: "webgpu",
        presentedAtMs: nowMs,
      };
    });

    const submitMs = Math.max(0, this.now() - submitStart);
    if (confirmation) {
      this.lastPresentedVersionKey = versionKey;
      this.lastPresentedRenderParamsKey = null;
      this.presentedNewContentFrames += 1;
      const accounting = this.sessionCore?.getAccountingSnapshot(this.domain, this.leaseGeneration);
      this.postMessage({
        kind: "presented",
        leaseGeneration: this.leaseGeneration,
        confirmation,
        mainSubmitMs: submitMs,
        gpuPassMs: accounting?.lastGpuPassMs ?? null,
        overlayOnly: true,
        allocatedVramBytes: accounting?.allocatedVramBytes ?? 0,
        presentedNewContentFrames: this.presentedNewContentFrames,
        rafIntervalMs: this.lastRafIntervalMs,
      });
    }
  }

  private disposeGpuResources(): number {
    this.picker?.dispose();
    this.picker = null;
    this.vectorPass?.dispose();
    this.vectorPass = null;
    this.renderer?.dispose();
    this.renderer = null;
    this.sessionCore?.disposeStandaloneSession();
    const remainingBytes =
      this.sessionCore?.getAccountingSnapshot(this.domain, this.leaseGeneration)
        .allocatedVramBytes ?? 0;
    this.sessionCore?.dispose();
    this.sessionCore = null;
    return remainingBytes;
  }

  private handleDeviceLoss(reason: string): void {
    if (this.deviceLost || this.retired) return;
    this.deviceLost = true;
    this.ready = false;
    this.cancelScheduledRaf();
    this.compositor.markDeviceLost();
    this.releaseStagedImageMedia();
    this.retainedBase = null;
    const droppedIds = this.videoQueue.drainAndClose("render-error", true);
    for (const requestId of droppedIds) {
      this.postToDecodePort({
        kind: "frame-consumed",
        requestId,
        generation: this.activeTarget?.generation ?? 0,
        frameIndex: this.activeTarget?.frameIndex ?? 0,
        outcome: "render-error",
      });
    }
    this.closePortSafely(this.decodePort);
    this.decodePort = null;
    const retiredBytes = this.disposeGpuResources();
    this.postMessage({
      kind: "device-lost",
      leaseGeneration: this.leaseGeneration,
      reason,
      retiredBytes,
      videoFrameStats: this.videoQueue.getStats(),
    });
  }

  private handleRetire(leaseGeneration: number, reason: string): void {
    if (this.retired) {
      this.postMessage({
        kind: "retired",
        leaseGeneration,
        reason,
        retiredBytes: 0,
        leakedVideoFrames: this.videoQueue.getStats().liveEstimate,
        videoFrameStats: this.videoQueue.getStats(),
      });
      return;
    }
    this.retiring = true;
    this.ready = false;
    this.initAbortController?.abort(reason);
    this.initAbortController = null;
    this.cancelScheduledRaf();
    this.compositor.invalidateResident();
    this.releaseStagedImageMedia();
    this.retainedBase = null;
    this.detachDecodePort("retiring");
    const retiredBytes = this.disposeGpuResources();
    const stats = this.videoQueue.getStats();
    this.retired = true;
    this.postMessage({
      kind: "retired",
      leaseGeneration,
      reason,
      retiredBytes,
      leakedVideoFrames: stats.liveEstimate,
      videoFrameStats: stats,
    });
  }

  getVideoFrameStats() {
    return this.videoQueue.getStats();
  }

  getPresentedNewContentFrames(): number {
    return this.presentedNewContentFrames;
  }

  isRetired(): boolean {
    return this.retired;
  }
}

export function attachWorkbenchRenderWorkerScope(
  scope: WorkbenchRenderWorkerScope,
  options?: Partial<WorkbenchRenderWorkerHostOptions>,
): WorkbenchRenderWorkerHost {
  const host = new WorkbenchRenderWorkerHost({
    ...options,
    postMessage: (message, transfer) => scope.postMessage(message, transfer),
    requestAnimationFrame:
      options?.requestAnimationFrame ??
      (scope.requestAnimationFrame ? (cb) => scope.requestAnimationFrame!(cb) : undefined),
    cancelAnimationFrame:
      options?.cancelAnimationFrame ??
      (scope.cancelAnimationFrame ? (handle) => scope.cancelAnimationFrame!(handle) : undefined),
  });
  scope.onmessage = (event: MessageEvent<MainToRenderWorkerMessage>) => {
    host.handleMessage(event.data);
  };
  return host;
}

if (
  typeof self !== "undefined" &&
  typeof window === "undefined" &&
  typeof (self as unknown as { postMessage?: unknown }).postMessage === "function"
) {
  attachWorkbenchRenderWorkerScope(self as unknown as WorkbenchRenderWorkerScope);
}
