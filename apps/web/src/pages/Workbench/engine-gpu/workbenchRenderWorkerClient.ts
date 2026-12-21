import type { CrossOriginIsolationScope } from "@/api/crossOriginIsolation";
import type { MediaEnhanceFullParams } from "../stage/shared/mediaImageEnhancer";
import type {
  FramePresentationController,
  PresentationConfirmation,
  PresentationTarget,
  ViewportRevisionEnvelope,
} from "./framePresentationProtocol";
import type { GpuBufferRegistrationHandle } from "./gpuDeviceSessionCore";
import type { PackedBitMaskSceneBuffers } from "./maskBitTileShader";
import type { WorkbenchGpuExternalLease, WorkbenchGpuRuntime } from "./runtime";
import type { GpuViewportTransform, WorkbenchGpuAdapterInfo, WorkbenchGpuDomain } from "./schemas";
import type { PackedVectorSceneBuffers } from "./vectorPacker";
import {
  clonePackedBitMaskBuffersForTransfer,
  clonePackedVectorBuffersForTransfer,
  coalesceViewportEnvelope,
  createViewportSeqlockBuffer,
  type MainToRenderWorkerMessage,
  type RenderWorkerToMainMessage,
  type SerializableWorkerRasterFrame,
  type SerializableWorkerTileEntry,
  type VideoFrameOwnershipStats,
  type ViewportSeqlockHandle,
  type ViewportTransportKind,
} from "./workbenchRenderWorkerProtocol";

export interface WorkbenchRenderWorkerLike {
  onmessage: ((event: MessageEvent<RenderWorkerToMainMessage>) => void) | null;
  onerror: ((event: ErrorEvent | { readonly message?: string }) => void) | null;
  onmessageerror?: ((event: MessageEvent) => void) | null;
  postMessage(message: MainToRenderWorkerMessage, transfer?: Transferable[]): void;
  terminate(): void;
}

export type WorkbenchRenderWorkerFactory = () => WorkbenchRenderWorkerLike;

export interface WorkbenchRenderWorkerReadyInfo {
  readonly lease: WorkbenchGpuExternalLease;
  readonly adapterInfo: WorkbenchGpuAdapterInfo;
  readonly hasTimestampQuery: boolean;
  readonly preferredFormat: GPUTextureFormat;
  readonly viewportTransport: ViewportTransportKind;
}

export interface WorkbenchRenderWorkerPresentedMeta {
  readonly mainSubmitMs: number;
  readonly gpuPassMs: number | null;
  readonly overlayOnly: boolean;
  readonly allocatedVramBytes: number;
  readonly presentedNewContentFrames: number;
  readonly rafIntervalMs: number | null;
}

export interface WorkbenchRenderWorkerClientCallbacks {
  readonly onReady?: (info: WorkbenchRenderWorkerReadyInfo) => void;
  readonly onUnavailable?: (reason: string, rejectedSoftwareAdapter: boolean) => void;
  readonly onStartFailed?: (reason: string) => void;
  readonly onPresented?: (
    confirmation: PresentationConfirmation,
    meta: WorkbenchRenderWorkerPresentedMeta,
  ) => void;
  readonly onFrameFailed?: (target: PresentationTarget, reason: string) => void;
  readonly onResidentInvalidated?: (
    sourceIdentity: string,
    residentToken: string | number | null,
    generation?: number,
    frameIndex?: number,
  ) => void;
  readonly onDeviceLossOrCrash?: (reason: string) => void;
  readonly onRetired?: (info: {
    readonly leaseGeneration: number;
    readonly reason: string;
    readonly retiredBytes: number;
    readonly leakedVideoFrames: number;
    readonly videoFrameStats: VideoFrameOwnershipStats;
  }) => void;
}

export interface WorkbenchRenderWorkerClientOptions {
  readonly runtime: WorkbenchGpuRuntime;
  readonly presentationController?: FramePresentationController<string> | null;
  readonly createWorker?: WorkbenchRenderWorkerFactory;
  readonly isolationScope?: CrossOriginIsolationScope;
  readonly preferSharedArrayBuffer?: boolean;
  readonly scheduleViewportFlush?: (flush: () => void) => void;
  readonly callbacks?: WorkbenchRenderWorkerClientCallbacks;
}

export interface StartWorkbenchRenderWorkerParams {
  readonly canvas: HTMLCanvasElement | OffscreenCanvas;
  readonly domain: WorkbenchGpuDomain;
  readonly surfaceKind: "image" | "video";
  readonly decodePort?: MessagePort;
  readonly workbenchId?: string;
}

export type StartWorkbenchRenderWorkerResult =
  | { readonly ok: true; readonly info: WorkbenchRenderWorkerReadyInfo }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly rejectedSoftwareAdapter?: boolean;
    };

export type WorkbenchRenderWorkerClientState =
  | "idle"
  | "starting"
  | "ready"
  | "retiring"
  | "retired"
  | "failed";

function defaultCreateWorkbenchRenderWorker(): WorkbenchRenderWorkerLike {
  return new Worker(new URL("./workbenchRender.worker.ts", import.meta.url), {
    type: "module",
  }) as unknown as WorkbenchRenderWorkerLike;
}

function defaultScheduleViewportFlush(flush: () => void): void {
  if (typeof queueMicrotask === "function") {
    queueMicrotask(flush);
    return;
  }
  void Promise.resolve().then(flush);
}

function closeTransferableBitmaps(
  baseImage: ImageBitmap | null,
  tiles: readonly SerializableWorkerTileEntry[],
): void {
  if (baseImage) {
    try {
      baseImage.close();
    } catch {
      void 0;
    }
  }
  for (const tile of tiles) {
    try {
      tile.image.close();
    } catch {
      void 0;
    }
  }
}

export class WorkbenchRenderWorkerClient {
  private readonly runtime: WorkbenchGpuRuntime;
  private readonly presentationController: FramePresentationController<string> | null;
  private readonly createWorker: WorkbenchRenderWorkerFactory;
  private readonly isolationScope: CrossOriginIsolationScope;
  private readonly preferSharedArrayBuffer: boolean;
  private readonly scheduleViewportFlush: (flush: () => void) => void;
  private callbacks: WorkbenchRenderWorkerClientCallbacks;

  private state: WorkbenchRenderWorkerClientState = "idle";
  private worker: WorkbenchRenderWorkerLike | null = null;
  private lease: WorkbenchGpuExternalLease | null = null;
  private bufferHandle: GpuBufferRegistrationHandle | null = null;
  private unregisterRetirement: (() => void) | null = null;
  private viewportSeqlock: ViewportSeqlockHandle | null = null;
  private viewportTransport: ViewportTransportKind = "post-message";

  private pendingViewport: ViewportRevisionEnvelope | null = null;
  private viewportFlushScheduled = false;
  private postedViewportMessages = 0;
  private seqlockWrites = 0;

  private startResolve: ((result: StartWorkbenchRenderWorkerResult) => void) | null = null;
  private retirePromise: Promise<boolean> | null = null;
  private retireResolve: ((confirmed: boolean) => void) | null = null;

  private nextRpcId = 1;
  private readonly pendingHoverPrepares = new Map<number, (ok: boolean) => void>();
  private readonly pendingHoverProbes = new Map<
    number,
    (result: {
      readonly annotationId: string | null;
      readonly rawPickId: number;
      readonly latencyMs: number;
    }) => void
  >();

  constructor(options: WorkbenchRenderWorkerClientOptions) {
    this.runtime = options.runtime;
    this.presentationController = options.presentationController ?? null;
    this.createWorker = options.createWorker ?? defaultCreateWorkbenchRenderWorker;
    this.isolationScope = options.isolationScope ?? globalThis;
    this.preferSharedArrayBuffer = options.preferSharedArrayBuffer ?? true;
    this.scheduleViewportFlush = options.scheduleViewportFlush ?? defaultScheduleViewportFlush;
    this.callbacks = options.callbacks ?? {};
  }

  setCallbacks(callbacks: WorkbenchRenderWorkerClientCallbacks): void {
    this.callbacks = callbacks;
  }

  getState(): WorkbenchRenderWorkerClientState {
    return this.state;
  }

  getLease(): WorkbenchGpuExternalLease | null {
    return this.lease;
  }

  getViewportTransport(): ViewportTransportKind {
    return this.viewportTransport;
  }

  getViewportTransportStats(): {
    readonly transport: ViewportTransportKind;
    readonly postedViewportMessages: number;
    readonly seqlockWrites: number;
  } {
    return {
      transport: this.viewportTransport,
      postedViewportMessages: this.postedViewportMessages,
      seqlockWrites: this.seqlockWrites,
    };
  }

  async start(params: StartWorkbenchRenderWorkerParams): Promise<StartWorkbenchRenderWorkerResult> {
    if (params.domain !== "2d-media") {
      return { ok: false, reason: "render-worker-2d-domain-only" };
    }
    if (this.state !== "idle") {
      return { ok: false, reason: `invalid-state:${this.state}` };
    }
    this.state = "starting";

    const lease = await this.runtime.acquireExternalDomainLease("2d-media", {
      workbenchId: params.workbenchId,
    });
    if (this.getState() === "retired") {
      this.closePortSafely(params.decodePort);
      if (lease) this.runtime.confirmExternalDomainRetirement(lease.generation, lease.leaseId);
      return { ok: false, reason: "retired-before-worker-start" };
    }
    if (!lease) {
      this.closePortSafely(params.decodePort);
      this.state = "failed";
      this.notifyStartFailed("external-lease-unavailable");
      return { ok: false, reason: "external-lease-unavailable" };
    }
    this.lease = lease;
    this.bufferHandle = this.runtime.registerBuffers("media", "2d-media", lease.generation);
    this.unregisterRetirement = this.runtime.registerDomainRetirementHandler(
      "2d-media",
      (context) => {
        if (this.lease?.generation !== context.generation) return true;
        void this.retire(context.reason);
        return false;
      },
    );

    let offscreen: OffscreenCanvas;
    try {
      if (typeof HTMLCanvasElement !== "undefined" && params.canvas instanceof HTMLCanvasElement) {
        if (typeof params.canvas.transferControlToOffscreen !== "function") {
          throw new Error("transferControlToOffscreen-unavailable");
        }
        offscreen = params.canvas.transferControlToOffscreen();
      } else {
        offscreen = params.canvas as OffscreenCanvas;
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.closePortSafely(params.decodePort);
      this.cleanupFailedBeforeWorkerStart(lease.generation, lease.leaseId, reason, false);
      this.notifyStartFailed(reason);
      return { ok: false, reason };
    }

    let worker: WorkbenchRenderWorkerLike;
    try {
      worker = this.createWorker();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.closePortSafely(params.decodePort);
      this.cleanupFailedBeforeWorkerStart(lease.generation, lease.leaseId, reason, false);
      this.notifyStartFailed(reason);
      return { ok: false, reason };
    }

    this.worker = worker;
    worker.onmessage = (event) => {
      this.handleWorkerMessage(event.data);
    };
    worker.onerror = (event) => {
      const msg = event && "message" in event && event.message ? event.message : "worker-error";
      this.handleCrashOrDeviceLoss(`webgpu-worker-crash: ${msg}`);
    };
    worker.onmessageerror = () => {
      this.handleCrashOrDeviceLoss("webgpu-worker-message-error");
    };

    const seqlock = this.preferSharedArrayBuffer
      ? createViewportSeqlockBuffer(this.isolationScope)
      : null;
    this.viewportSeqlock = seqlock;
    this.viewportTransport = seqlock ? "shared-array-buffer" : "post-message";

    const transfer: Transferable[] = [offscreen as unknown as Transferable];
    if (params.decodePort) {
      transfer.push(params.decodePort);
    }

    return new Promise<StartWorkbenchRenderWorkerResult>((resolve) => {
      this.startResolve = resolve;
      try {
        worker.postMessage(
          {
            kind: "init",
            leaseGeneration: lease.generation,
            domain: "2d-media",
            surfaceKind: params.surfaceKind,
            canvas: offscreen,
            viewportBuffer: seqlock ? seqlock.buffer : null,
            ...(params.decodePort ? { decodePort: params.decodePort } : {}),
          },
          transfer,
        );
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        if (params.decodePort) {
          try {
            params.decodePort.close();
          } catch {
            void 0;
          }
        }
        this.handleCrashOrDeviceLoss(`webgpu-worker-init-post-failed: ${reason}`);
      }
    });
  }

  private closePortSafely(port: MessagePort | undefined): void {
    if (!port) return;
    try {
      port.close();
    } catch {
      void 0;
    }
  }

  private notifyStartFailed(reason: string): void {
    if (this.callbacks.onStartFailed) {
      this.callbacks.onStartFailed(reason);
      return;
    }
    this.callbacks.onDeviceLossOrCrash?.(reason);
  }

  private cleanupFailedBeforeWorkerStart(
    generation: number,
    leaseId: string,
    reason: string,
    tripDeviceLoss: boolean,
  ): void {
    this.unregisterRetirement?.();
    this.unregisterRetirement = null;
    this.bufferHandle?.dispose();
    this.bufferHandle = null;
    this.lease = null;
    this.state = "failed";
    if (tripDeviceLoss) {
      this.runtime.reportExternalDomainDeviceLoss(generation, reason);
    } else {
      this.runtime.confirmExternalDomainRetirement(generation, leaseId);
    }
  }

  private settleStart(result: StartWorkbenchRenderWorkerResult): void {
    const resolve = this.startResolve;
    this.startResolve = null;
    resolve?.(result);
  }

  private rejectAllPendingRpcs(): void {
    for (const [id, resolve] of this.pendingHoverPrepares) {
      this.pendingHoverPrepares.delete(id);
      resolve(false);
    }
    for (const [id, resolve] of this.pendingHoverProbes) {
      this.pendingHoverProbes.delete(id);
      resolve({ annotationId: null, rawPickId: 0, latencyMs: 0 });
    }
  }

  private handleWorkerMessage(message: RenderWorkerToMainMessage): void {
    const activeLease = this.lease;
    if (!activeLease || message.leaseGeneration !== activeLease.generation) {
      return;
    }

    switch (message.kind) {
      case "ready": {
        if (this.state !== "starting") return;
        this.state = "ready";
        this.viewportTransport = message.viewportTransport;
        const info: WorkbenchRenderWorkerReadyInfo = {
          lease: activeLease,
          adapterInfo: message.adapterInfo,
          hasTimestampQuery: message.hasTimestampQuery,
          preferredFormat: message.preferredFormat,
          viewportTransport: message.viewportTransport,
        };
        this.settleStart({ ok: true, info });
        this.callbacks.onReady?.(info);
        return;
      }
      case "unavailable": {
        this.unregisterRetirement?.();
        this.unregisterRetirement = null;
        this.bufferHandle?.dispose();
        this.bufferHandle = null;
        this.lease = null;
        this.state = "failed";
        this.terminateWorkerSafely();
        this.runtime.confirmExternalDomainRetirement(activeLease.generation, activeLease.leaseId);
        this.settleStart({
          ok: false,
          reason: message.reason,
          rejectedSoftwareAdapter: message.rejectedSoftwareAdapter,
        });
        this.callbacks.onUnavailable?.(message.reason, message.rejectedSoftwareAdapter);
        return;
      }
      case "presented": {
        if (this.state !== "ready") return;
        this.bufferHandle?.sync({ kind: "media", bytes: message.allocatedVramBytes });
        this.runtime.recordFrameTelemetry({
          backend: "webgpu",
          mainSubmitMs: message.mainSubmitMs,
          gpuPassMs: message.gpuPassMs,
        });
        this.callbacks.onPresented?.(message.confirmation, {
          mainSubmitMs: message.mainSubmitMs,
          gpuPassMs: message.gpuPassMs,
          overlayOnly: message.overlayOnly,
          allocatedVramBytes: message.allocatedVramBytes,
          presentedNewContentFrames: message.presentedNewContentFrames,
          rafIntervalMs: message.rafIntervalMs,
        });
        return;
      }
      case "frame-failed": {
        if (this.state !== "ready") return;
        this.presentationController?.failTarget(message.target, message.reason);
        this.callbacks.onFrameFailed?.(message.target, message.reason);
        return;
      }
      case "resident-invalidated": {
        if (this.state !== "ready") return;
        const controller = this.presentationController;
        const appliesToController =
          message.generation === undefined ||
          controller?.getTarget().generation === message.generation ||
          controller?.getResidentBase()?.generation === message.generation;
        if (appliesToController) {
          controller?.invalidateResident();
        }
        this.callbacks.onResidentInvalidated?.(
          message.sourceIdentity,
          message.residentToken,
          message.generation,
          message.frameIndex,
        );
        return;
      }
      case "hover-prepared": {
        const resolve = this.pendingHoverPrepares.get(message.requestId);
        if (resolve) {
          this.pendingHoverPrepares.delete(message.requestId);
          resolve(message.ok);
        }
        return;
      }
      case "hover-probed": {
        const resolve = this.pendingHoverProbes.get(message.requestId);
        if (resolve) {
          this.pendingHoverProbes.delete(message.requestId);
          this.runtime.recordPickTelemetry(message.latencyMs);
          resolve({
            annotationId: message.annotationId,
            rawPickId: message.rawPickId,
            latencyMs: message.latencyMs,
          });
        }
        return;
      }
      case "telemetry": {
        if (this.state !== "ready") return;
        this.bufferHandle?.sync({ kind: "media", bytes: message.accounting.allocatedVramBytes });
        return;
      }
      case "device-lost": {
        this.handleCrashOrDeviceLoss(message.reason);
        return;
      }
      case "retired": {
        this.finalizeExplicitRetirement(activeLease.generation, activeLease.leaseId, message);
        return;
      }
      default: {
        const exhaustive: never = message;
        void exhaustive;
      }
    }
  }

  private finalizeExplicitRetirement(
    generation: number,
    leaseId: string,
    message: Extract<RenderWorkerToMainMessage, { kind: "retired" }>,
  ): void {
    this.unregisterRetirement?.();
    this.unregisterRetirement = null;
    this.bufferHandle?.dispose();
    this.bufferHandle = null;
    this.lease = null;
    this.viewportSeqlock = null;
    this.pendingViewport = null;
    this.rejectAllPendingRpcs();
    this.state = "retired";
    this.terminateWorkerSafely();
    this.runtime.confirmExternalDomainRetirement(generation, leaseId);
    this.settleStart({ ok: false, reason: message.reason });
    const resolve = this.retireResolve;
    this.retireResolve = null;
    resolve?.(true);
    this.callbacks.onRetired?.({
      leaseGeneration: generation,
      reason: message.reason,
      retiredBytes: message.retiredBytes,
      leakedVideoFrames: message.leakedVideoFrames,
      videoFrameStats: message.videoFrameStats,
    });
  }

  private handleCrashOrDeviceLoss(reason: string): void {
    if (this.state === "failed" || this.state === "retired") return;
    const lease = this.lease;
    this.unregisterRetirement?.();
    this.unregisterRetirement = null;
    this.bufferHandle?.dispose();
    this.bufferHandle = null;
    this.lease = null;
    this.viewportSeqlock = null;
    this.pendingViewport = null;
    this.rejectAllPendingRpcs();
    this.state = "failed";
    this.terminateWorkerSafely();
    if (lease) {
      this.runtime.reportExternalDomainDeviceLoss(lease.generation, reason);
    }
    this.presentationController?.handleDeviceLoss(reason);
    this.settleStart({ ok: false, reason });
    const resolveRetire = this.retireResolve;
    this.retireResolve = null;
    resolveRetire?.(false);
    this.callbacks.onDeviceLossOrCrash?.(reason);
  }

  private terminateWorkerSafely(): void {
    const w = this.worker;
    this.worker = null;
    if (!w) return;
    w.onmessage = null;
    w.onerror = null;
    w.onmessageerror = null;
    try {
      w.terminate();
    } catch {
      void 0;
    }
  }

  private postToWorker(message: MainToRenderWorkerMessage, transfer: Transferable[] = []): boolean {
    if (!this.worker || !this.lease || this.state !== "ready") {
      return false;
    }
    try {
      this.worker.postMessage(message, transfer);
      return true;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.handleCrashOrDeviceLoss(`webgpu-worker-post-failed: ${reason}`);
      return false;
    }
  }

  attachDecodePort(port: MessagePort): boolean {
    if (!this.lease || (this.state !== "ready" && this.state !== "starting") || !this.worker) {
      try {
        port.close();
      } catch {
        void 0;
      }
      return false;
    }
    try {
      this.worker.postMessage(
        {
          kind: "attach-decode-port",
          leaseGeneration: this.lease.generation,
          port,
        },
        [port],
      );
      return true;
    } catch (error) {
      try {
        port.close();
      } catch {
        void 0;
      }
      const reason = error instanceof Error ? error.message : String(error);
      this.handleCrashOrDeviceLoss(`webgpu-worker-port-attach-failed: ${reason}`);
      return false;
    }
  }

  detachDecodePort(): void {
    if (!this.lease || this.state !== "ready") return;
    this.postToWorker({
      kind: "detach-decode-port",
      leaseGeneration: this.lease.generation,
    });
  }

  setTarget(params: {
    readonly target: PresentationTarget;
    readonly overlayOnly: boolean;
    readonly smoothing: boolean;
    readonly enhanceParams: MediaEnhanceFullParams;
  }): boolean {
    if (!this.lease || this.state !== "ready") return false;
    return this.postToWorker({
      kind: "set-target",
      leaseGeneration: this.lease.generation,
      target: params.target,
      overlayOnly: params.overlayOnly,
      smoothing: params.smoothing,
      enhanceParams: params.enhanceParams,
    });
  }

  updateViewport(envelope: ViewportRevisionEnvelope, frameIndex = 0): boolean {
    if (!this.lease || this.state !== "ready") return false;
    if (this.viewportSeqlock) {
      this.viewportSeqlock.write({
        generation: envelope.generation,
        frameIndex,
        viewportRevision: envelope.viewportRevision,
        panX: envelope.viewport.panX,
        panY: envelope.viewport.panY,
        scale: envelope.viewport.scale,
        canvasWidth: envelope.viewport.canvasWidth,
        canvasHeight: envelope.viewport.canvasHeight,
        dpr: envelope.viewport.dpr,
        imageWidth: envelope.imageWidth,
        imageHeight: envelope.imageHeight,
      });
      this.seqlockWrites += 1;
      return true;
    }
    this.pendingViewport = coalesceViewportEnvelope(this.pendingViewport, envelope);
    if (!this.viewportFlushScheduled) {
      this.viewportFlushScheduled = true;
      this.scheduleViewportFlush(() => {
        this.viewportFlushScheduled = false;
        this.flushPendingViewport();
      });
    }
    return true;
  }

  flushPendingViewport(): boolean {
    if (!this.pendingViewport || !this.lease || this.state !== "ready") return false;
    const envelope = this.pendingViewport;
    this.pendingViewport = null;
    const sent = this.postToWorker({
      kind: "update-viewport",
      leaseGeneration: this.lease.generation,
      envelope,
    });
    if (sent) {
      this.postedViewportMessages += 1;
    }
    return sent;
  }

  syncOverlay(params: {
    readonly target: PresentationTarget;
    readonly vectors: PackedVectorSceneBuffers | null;
    readonly masks: PackedBitMaskSceneBuffers | null;
    readonly imageWidth: number;
    readonly imageHeight: number;
  }): boolean {
    if (!this.lease || this.state !== "ready") return false;
    const clonedVecs = clonePackedVectorBuffersForTransfer(params.vectors);
    const clonedMasks = clonePackedBitMaskBuffersForTransfer(params.masks);
    const transfer: Transferable[] = [...clonedVecs.transfer, ...clonedMasks.transfer];
    return this.postToWorker(
      {
        kind: "sync-overlay",
        leaseGeneration: this.lease.generation,
        envelope: {
          sourceIdentity: params.target.sourceIdentity,
          generation: params.target.generation,
          frameIndex: params.target.frameIndex,
          overlayRevision: params.target.overlayRevision,
          payload: {
            vectors: clonedVecs.buffers,
            masks: clonedMasks.buffers,
            imageWidth: params.imageWidth,
            imageHeight: params.imageHeight,
          },
        },
      },
      transfer,
    );
  }

  submitImageFrame(params: {
    readonly sourceIdentity: string;
    readonly generation: number;
    readonly frameIndex: number;
    readonly baseImage: ImageBitmap | null;
    readonly imageWidth: number;
    readonly imageHeight: number;
    readonly tiles: readonly SerializableWorkerTileEntry[];
    readonly rasterFrame: SerializableWorkerRasterFrame | null;
    readonly residentToken: string | number | null;
  }): boolean {
    if (!this.lease || this.state !== "ready") {
      closeTransferableBitmaps(params.baseImage, params.tiles);
      return false;
    }
    const transfer: Transferable[] = [];
    if (params.baseImage) {
      transfer.push(params.baseImage);
    }
    for (const tile of params.tiles) {
      transfer.push(tile.image);
    }
    const sent = this.postToWorker(
      {
        kind: "submit-image-frame",
        leaseGeneration: this.lease.generation,
        sourceIdentity: params.sourceIdentity,
        generation: params.generation,
        frameIndex: params.frameIndex,
        baseImage: params.baseImage,
        imageWidth: params.imageWidth,
        imageHeight: params.imageHeight,
        tiles: params.tiles,
        rasterFrame: params.rasterFrame,
        residentToken: params.residentToken,
      },
      transfer,
    );
    if (!sent) {
      closeTransferableBitmaps(params.baseImage, params.tiles);
    }
    return sent;
  }

  invalidateResident(sourceIdentity: string, reason: string): boolean {
    if (!this.lease || this.state !== "ready") return false;
    return this.postToWorker({
      kind: "invalidate-resident",
      leaseGeneration: this.lease.generation,
      sourceIdentity,
      reason,
    });
  }

  prepareHover(
    target: PresentationTarget,
    viewport: GpuViewportTransform,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (signal?.aborted || !this.lease || this.state !== "ready") {
      return Promise.resolve(false);
    }
    const requestId = this.nextRpcId++;
    return new Promise<boolean>((resolve) => {
      const onAbort = () => {
        this.pendingHoverPrepares.delete(requestId);
        resolve(false);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pendingHoverPrepares.set(requestId, (ok) => {
        signal?.removeEventListener("abort", onAbort);
        resolve(ok);
      });
      const sent = this.postToWorker({
        kind: "prepare-hover",
        leaseGeneration: this.lease!.generation,
        requestId,
        target,
        viewport,
      });
      if (!sent) {
        this.pendingHoverPrepares.delete(requestId);
        signal?.removeEventListener("abort", onAbort);
        resolve(false);
      }
    });
  }

  probeHover(
    target: PresentationTarget,
    viewport: GpuViewportTransform,
    cssX: number,
    cssY: number,
  ): Promise<{
    readonly annotationId: string | null;
    readonly rawPickId: number;
    readonly latencyMs: number;
  }> {
    if (!this.lease || this.state !== "ready") {
      return Promise.resolve({ annotationId: null, rawPickId: 0, latencyMs: 0 });
    }
    const requestId = this.nextRpcId++;
    return new Promise((resolve) => {
      this.pendingHoverProbes.set(requestId, resolve);
      const sent = this.postToWorker({
        kind: "probe-hover",
        leaseGeneration: this.lease!.generation,
        requestId,
        target,
        viewport,
        cssX,
        cssY,
      });
      if (!sent) {
        this.pendingHoverProbes.delete(requestId);
        resolve({ annotationId: null, rawPickId: 0, latencyMs: 0 });
      }
    });
  }

  retire(reason: string): Promise<boolean> {
    if (this.state === "retired") return Promise.resolve(true);
    if (this.state === "idle" || this.state === "failed") return Promise.resolve(false);
    if (this.retirePromise) return this.retirePromise;

    const lease = this.lease;
    const worker = this.worker;
    if (!lease || !worker) {
      this.state = "retired";
      return Promise.resolve(true);
    }

    this.state = "retiring";
    this.pendingViewport = null;
    this.rejectAllPendingRpcs();
    this.runtime.beginExternalDomainRetirement?.(lease.generation, lease.leaseId, reason);

    this.retirePromise = new Promise<boolean>((resolve) => {
      this.retireResolve = resolve;
      try {
        worker.postMessage({
          kind: "retire",
          leaseGeneration: lease.generation,
          reason,
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        this.handleCrashOrDeviceLoss(`webgpu-worker-retire-post-failed: ${msg}`);
      }
    });
    return this.retirePromise;
  }
}
