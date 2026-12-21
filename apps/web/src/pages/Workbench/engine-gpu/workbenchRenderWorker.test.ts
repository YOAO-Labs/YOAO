import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_MEDIA_ENHANCE_ADVANCED,
  resolveMediaEnhanceFullParams,
} from "../stage/shared/mediaImageEnhancer";
import { createWorkbenchMediaBudget } from "../stage/shared/workbenchMediaBudget";
import {
  FramePresentationController,
  type PresentationConfirmation,
  type PresentationTarget,
} from "./framePresentationProtocol";
import type { GpuDeviceNavigatorLike } from "./gpuDeviceSessionCore";
import { WorkbenchGpuRuntime } from "./runtime";
import type { GpuViewportTransform } from "./schemas";
import {
  WorkbenchRenderWorkerHost,
  type WorkerPickerLike,
  type WorkerRendererLike,
  type WorkerVectorMaskPassLike,
} from "./workbenchRender.worker";
import { WebGpuClaheSurfaceRenderer, type WebGpuSurfaceFrame } from "./clahePipeline";
import { GPU_BUFFER_USAGE, GPU_MAP_MODE, GPU_SHADER_STAGE, GPU_TEXTURE_USAGE } from "./schemas";
import {
  WorkbenchRenderWorkerClient,
  type WorkbenchRenderWorkerLike,
} from "./workbenchRenderWorkerClient";
import {
  BoundedVideoFrameSlotQueue,
  createDirectDecodePortBackpressureController,
  createViewportSeqlockBuffer,
  readViewportSeqlock,
  safeTransferVideoFrame,
  writeViewportSeqlock,
  type DecodeWorkerToRenderWorkerMessage,
  type MainToRenderWorkerMessage,
  type RenderWorkerToDecodeWorkerMessage,
  type RenderWorkerToMainMessage,
} from "./workbenchRenderWorkerProtocol";

const BASE_ENHANCE = resolveMediaEnhanceFullParams("", DEFAULT_MEDIA_ENHANCE_ADVANCED);

const BASE_VIEWPORT: GpuViewportTransform = {
  canvasWidth: 800,
  canvasHeight: 600,
  dpr: 1,
  panX: 0,
  panY: 0,
  scale: 1,
};

const CONTAINER_RECT = { left: 0, top: 0, width: 800, height: 600 } as DOMRect;

interface TrackedFakeVideoFrame {
  readonly id: number;
  readonly frameIndex: number;
  readonly generation: number;
  readonly sourceIdentity: string;
  readonly displayWidth: number;
  readonly displayHeight: number;
  readonly codedWidth: number;
  readonly codedHeight: number;
  closed: boolean;
  closeCount: number;
  close(): void;
}

class VideoFrameLeakTracker {
  private nextId = 1;
  readonly all: TrackedFakeVideoFrame[] = [];

  create(
    sourceIdentity: string,
    generation: number,
    frameIndex: number,
    width = 1280,
    height = 720,
  ): TrackedFakeVideoFrame {
    const frame: TrackedFakeVideoFrame = {
      id: this.nextId++,
      sourceIdentity,
      generation,
      frameIndex,
      displayWidth: width,
      displayHeight: height,
      codedWidth: width,
      codedHeight: height,
      closed: false,
      closeCount: 0,
      close() {
        this.closeCount += 1;
        this.closed = true;
      },
    };
    this.all.push(frame);
    return frame;
  }

  liveFrames(): TrackedFakeVideoFrame[] {
    return this.all.filter((frame) => !frame.closed);
  }

  liveCount(): number {
    return this.liveFrames().length;
  }
}

interface PairedFakePort<TOut, TIn> {
  readonly port: MessagePort;
  readonly sent: TOut[];
  readonly received: TIn[];
  closed: boolean;
  setThrowOnSend(enabled: boolean): void;
}

function createPairedFakeMessageChannel<TA, TB>(): {
  readonly port1: PairedFakePort<TA, TB>;
  readonly port2: PairedFakePort<TB, TA>;
} {
  const sent1: TA[] = [];
  const received1: TB[] = [];
  const sent2: TB[] = [];
  const received2: TA[] = [];
  let closed1 = false;
  let closed2 = false;
  let throw1 = false;
  let throw2 = false;

  const p1: MessagePort = {
    onmessage: null,
    onmessageerror: null,
    start() {},
    close() {
      closed1 = true;
    },
    postMessage(msg: TA) {
      if (throw1 || closed1) {
        throw new Error("port1-send-failed");
      }
      sent1.push(msg);
      if (closed2) return;
      received2.push(msg);
      p2.onmessage?.({ data: msg } as MessageEvent);
    },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return false;
    },
  } as unknown as MessagePort;

  const p2: MessagePort = {
    onmessage: null,
    onmessageerror: null,
    start() {},
    close() {
      closed2 = true;
    },
    postMessage(msg: TB) {
      if (throw2 || closed2) {
        throw new Error("port2-send-failed");
      }
      sent2.push(msg);
      if (closed1) return;
      received1.push(msg);
      p1.onmessage?.({ data: msg } as MessageEvent);
    },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return false;
    },
  } as unknown as MessagePort;

  return {
    port1: {
      port: p1,
      sent: sent1,
      received: received1,
      get closed() {
        return closed1;
      },
      set closed(val: boolean) {
        closed1 = val;
      },
      setThrowOnSend(enabled: boolean) {
        throw1 = enabled;
      },
    },
    port2: {
      port: p2,
      sent: sent2,
      received: received2,
      get closed() {
        return closed2;
      },
      set closed(val: boolean) {
        closed2 = val;
      },
      setThrowOnSend(enabled: boolean) {
        throw2 = enabled;
      },
    },
  };
}

interface ControlledGpuHarness {
  readonly gpu: GpuDeviceNavigatorLike;
  readonly deviceDestroyCount: () => number;
  readonly triggerDeviceLoss: (reason?: string) => void;
  readonly requestDeviceSpy: ReturnType<typeof vi.fn>;
}

function createControlledGpuHarness(options?: {
  readonly softwareAdapter?: boolean;
}): ControlledGpuHarness {
  let destroyCount = 0;
  let resolveLost: ((info: GPUDeviceLostInfo) => void) | null = null;

  const makeDevice = () => {
    const device = {
      features: new Set(["core-features-and-limits", "timestamp-query"]),
      limits: {
        maxTextureDimension2D: 16_384,
        maxTextureArrayLayers: 256,
        maxStorageBufferBindingSize: 512 * 1024 * 1024,
        maxBufferSize: 1024 * 1024 * 1024,
      },
      lost: new Promise<GPUDeviceLostInfo>((resolve) => {
        resolveLost = resolve;
      }),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      destroy: vi.fn(() => {
        destroyCount += 1;
      }),
      queue: {
        writeBuffer: vi.fn(),
        submit: vi.fn(),
        onSubmittedWorkDone: vi.fn(async () => undefined),
      },
    } as unknown as GPUDevice;
    return device;
  };

  const requestDeviceSpy = vi.fn(async () => makeDevice());
  const adapter = {
    info: options?.softwareAdapter
      ? {
          vendor: "google",
          architecture: "swiftshader",
          device: "swiftshader",
          description: "Google SwiftShader",
          isFallbackAdapter: true,
        }
      : {
          vendor: "nvidia",
          architecture: "ampere",
          device: "rtx-3090",
          description: "NVIDIA RTX 3090",
          isFallbackAdapter: false,
        },
    features: new Set(["core-features-and-limits", "timestamp-query"]),
    limits: {
      maxBufferSize: 1024 * 1024 * 1024,
      maxStorageBufferBindingSize: 512 * 1024 * 1024,
      maxTextureDimension2D: 16_384,
      maxTextureArrayLayers: 256,
      maxComputeWorkgroupsPerDimension: 65_535,
    },
    requestDevice: requestDeviceSpy,
  } as unknown as GPUAdapter;

  return {
    gpu: {
      requestAdapter: vi.fn(async () => adapter),
      getPreferredCanvasFormat: () => "rgba8unorm",
    },
    deviceDestroyCount: () => destroyCount,
    triggerDeviceLoss: (reason = "simulated-worker-loss") => {
      resolveLost?.({ reason: "unknown", message: reason } as GPUDeviceLostInfo);
    },
    requestDeviceSpy,
  };
}

interface FakeRenderedFrameRecord {
  readonly overlayOnly: boolean;
  readonly sourceIdentity: string | null;
  readonly frameToken: string | number | null;
  readonly retainedToken: string | number | null;
  readonly viewport: GpuViewportTransform;
  readonly overlayRevision: number;
  readonly frameIndex: number | null;
}

interface WorkerRigOptions {
  readonly gpuHarness?: ControlledGpuHarness;
  readonly failRenderNext?: boolean;
  readonly throwRenderNext?: boolean;
  readonly holdRetire?: boolean;
  readonly bufferBytesOnRender?: number;
}

function createInProcessWorkerRig(options?: WorkerRigOptions) {
  const gpuHarness = options?.gpuHarness ?? createControlledGpuHarness();
  const rafQueue = new Map<number, FrameRequestCallback>();
  let nextRafId = 1;
  let nowMs = 1000;
  let terminated = false;
  let failNextRender = options?.failRenderNext ?? false;
  let throwNextRender = options?.throwRenderNext ?? false;
  let holdRetire = options?.holdRetire ?? false;
  let heldRetireMessage: MainToRenderWorkerMessage | null = null;
  const renderedFrames: FakeRenderedFrameRecord[] = [];
  let lastSyncedOverlayRev = 0;
  let lastOverlayHasPrimitives = false;
  const retainedTokens = new Map<string, { width: number; height: number }>();
  const messagesToMain: RenderWorkerToMainMessage[] = [];
  const messagesToWorker: MainToRenderWorkerMessage[] = [];

  const workerHandle: WorkbenchRenderWorkerLike = {
    onmessage: null,
    onerror: null,
    onmessageerror: null,
    postMessage(message: MainToRenderWorkerMessage) {
      if (terminated) throw new Error("worker-terminated");
      messagesToWorker.push(message);
      if (message.kind === "retire" && holdRetire) {
        heldRetireMessage = message;
        return;
      }
      hostRef.handleMessage(message);
    },
    terminate() {
      terminated = true;
      rafQueue.clear();
    },
  };

  const hostRef = new WorkbenchRenderWorkerHost({
    gpu: gpuHarness.gpu,
    now: () => nowMs,
    requestAnimationFrame: (cb) => {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    },
    cancelAnimationFrame: (id) => {
      rafQueue.delete(id);
    },
    postMessage: (msg) => {
      messagesToMain.push(msg);
      if (!terminated) {
        workerHandle.onmessage?.({ data: msg } as MessageEvent<RenderWorkerToMainMessage>);
      }
    },
    createRenderer: (host) => {
      const budget = host.registerBuffers("media", "2d-media");
      const renderer: WorkerRendererLike = {
        renderFrame(request) {
          if (throwNextRender) {
            throwNextRender = false;
            throw new Error("simulated-render-throw");
          }
          if (failNextRender) {
            failNextRender = false;
            return false;
          }
          budget.sync({ kind: "media", bytes: options?.bufferBytesOnRender ?? 4 * 1024 * 1024 });
          if ("overlayOnly" in request) {
            renderedFrames.push({
              overlayOnly: true,
              sourceIdentity: null,
              frameToken: null,
              retainedToken: null,
              viewport: request.viewport,
              overlayRevision: lastSyncedOverlayRev,
              frameIndex: null,
            });
            return true;
          }
          if (request.externalVideo) {
            const token = request.externalVideo.frameToken;
            retainedTokens.set(`${request.sourceIdentity}::${token}`, {
              width: request.externalVideo.width,
              height: request.externalVideo.height,
            });
            const src = request.externalVideo.source as unknown as Partial<TrackedFakeVideoFrame>;
            renderedFrames.push({
              overlayOnly: false,
              sourceIdentity: request.sourceIdentity,
              frameToken: token,
              retainedToken: null,
              viewport: request.viewport,
              overlayRevision: lastSyncedOverlayRev,
              frameIndex: typeof src.frameIndex === "number" ? src.frameIndex : null,
            });
            return true;
          }
          if (request.retainedExternalFrame) {
            const key = `${request.sourceIdentity}::${request.retainedExternalFrame.frameToken}`;
            if (!retainedTokens.has(key)) return false;
            renderedFrames.push({
              overlayOnly: false,
              sourceIdentity: request.sourceIdentity,
              frameToken: null,
              retainedToken: request.retainedExternalFrame.frameToken,
              viewport: request.viewport,
              overlayRevision: lastSyncedOverlayRev,
              frameIndex: null,
            });
            return true;
          }
          renderedFrames.push({
            overlayOnly: false,
            sourceIdentity: request.sourceIdentity,
            frameToken: "image-base",
            retainedToken: request.retainBaseTexture ? "retained-image" : null,
            viewport: request.viewport,
            overlayRevision: lastSyncedOverlayRev,
            frameIndex: 0,
          });
          return true;
        },
        hasRetainedExternalVideoFrame(sourceIdentity, token) {
          return retainedTokens.has(`${sourceIdentity}::${token}`);
        },
        dispose() {
          retainedTokens.clear();
          budget.dispose();
        },
      };
      return renderer;
    },
    createVectorMaskPass: () => {
      const pass: WorkerVectorMaskPassLike = {
        syncScene(scene) {
          lastSyncedOverlayRev =
            (scene.vectors?.revision ?? 0) * 1000 + (scene.masks?.revision ?? 0);
          lastOverlayHasPrimitives = Boolean(scene.vectors?.shapeCount || scene.masks?.tileCount);
        },
        hasDrawablePrimitives() {
          return lastOverlayHasPrimitives;
        },
        dispose() {
          lastOverlayHasPrimitives = false;
        },
      };
      return pass;
    },
    createPicker: () => {
      const picker: WorkerPickerLike = {
        invalidateHoverCache() {},
        async prepareViewport() {},
        async pickAtScreenPoint() {
          return {
            annotationId: "worker-hit-1",
            rawPickId: 1,
            latencyMs: 0.3,
            source: "r32uint-gpu",
          };
        },
        dispose() {},
      };
      return picker;
    },
  });

  return {
    gpuHarness,
    workerHandle,
    host: hostRef,
    renderedFrames,
    messagesToMain,
    messagesToWorker,
    isTerminated: () => terminated,
    setFailNextRender: (value: boolean) => {
      failNextRender = value;
    },
    setThrowNextRender: (value: boolean) => {
      throwNextRender = value;
    },
    releaseHeldRetire: () => {
      if (!heldRetireMessage) return;
      const msg = heldRetireMessage;
      heldRetireMessage = null;
      holdRetire = false;
      hostRef.handleMessage(msg);
    },
    triggerCrash: (message = "fatal-worker-oom") => {
      workerHandle.onerror?.({ message });
    },
    flushRaf: (stepMs = 16) => {
      nowMs += stepMs;
      const entries = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, cb] of entries) {
        cb(nowMs);
      }
    },
  };
}

function createFakeOffscreenCanvas(): OffscreenCanvas {
  return { width: 800, height: 600 } as unknown as OffscreenCanvas;
}

function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function createMinimalPackedVectors(revision: number) {
  return {
    obbData: new ArrayBuffer(48),
    obbCount: 1,
    triData: new ArrayBuffer(0),
    triVertexCount: 0,
    segData: new ArrayBuffer(0),
    segCount: 0,
    circleData: new ArrayBuffer(0),
    circleCount: 0,
    maxDrawRank: 1,
    shapeCount: 1,
    recompiledShapeCount: 1,
    reusedShapeCount: 0,
    pickIdToAnnotationId: ["", `ann-rev-${revision}`],
    candidateLabels: [],
    revision,
  };
}

describe("WorkbenchRenderWorker U3b pipeline", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("enforces U1a dual-domain exclusivity (<= 1 active device) and requires explicit worker retirement before 3D acquisition", async () => {
    const coordinator = createWorkbenchMediaBudget({ deviceMemory: 8 });
    const mainGpu = createControlledGpuHarness();
    const workerRig = createInProcessWorkerRig({ holdRetire: true });
    const runtime = new WorkbenchGpuRuntime({
      coordinator,
      gpu: mainGpu.gpu,
      workbenchId: "wb-dual",
    });

    const client = new WorkbenchRenderWorkerClient({
      runtime,
      createWorker: () => workerRig.workerHandle,
      isolationScope: { crossOriginIsolated: false },
    });

    const rejected3d = await client.start({
      canvas: createFakeOffscreenCanvas(),
      domain: "3d-multimodal",
      surfaceKind: "image",
    });
    expect(rejected3d).toEqual({ ok: false, reason: "render-worker-2d-domain-only" });

    const started = await client.start({
      canvas: createFakeOffscreenCanvas(),
      domain: "2d-media",
      surfaceKind: "video",
    });
    expect(started.ok).toBe(true);
    expect(runtime.getHandoffTelemetry()).toMatchObject({
      activeDomain: "2d-media",
      activeDeviceCount: 1,
      peakActiveDevices: 1,
    });

    const blocked3d = await runtime.acquireSession({ domain: "3d-multimodal" });
    expect(blocked3d).toBeNull();
    expect(mainGpu.requestDeviceSpy).not.toHaveBeenCalled();
    expect(runtime.getStatus(true).fallbackReason).toBe("webgpu-domain-retirement-pending");
    expect(workerRig.isTerminated()).toBe(false);

    workerRig.releaseHeldRetire();
    await Promise.resolve();

    expect(workerRig.isTerminated()).toBe(true);
    expect(workerRig.gpuHarness.deviceDestroyCount()).toBe(1);
    expect(runtime.getHandoffTelemetry()).toMatchObject({
      activeDomain: null,
      activeDeviceCount: 0,
      peakActiveDevices: 1,
      retiredDomainBufferBytes: 0,
    });

    const session3d = await runtime.acquireSession({ domain: "3d-multimodal" });
    expect(session3d).not.toBeNull();
    expect(session3d?.domain).toBe("3d-multimodal");
    expect(runtime.getHandoffTelemetry()).toMatchObject({
      activeDomain: "3d-multimodal",
      activeDeviceCount: 1,
      peakActiveDevices: 1,
      retiredDomainBufferBytes: 0,
    });

    runtime.dispose();
    coordinator.dispose();
  });

  it("handles worker abnormal crash and device loss with cooldown, zero retired ledger, and clean recovery", async () => {
    let now = 1000;
    const coordinator = createWorkbenchMediaBudget({ deviceMemory: 8 });
    const mainGpu = createControlledGpuHarness();
    const workerRig = createInProcessWorkerRig({ bufferBytesOnRender: 12 * 1024 * 1024 });
    const runtime = new WorkbenchGpuRuntime({
      coordinator,
      gpu: mainGpu.gpu,
      now: () => now,
      cooldownMs: 30_000,
    });
    const controller = new FramePresentationController<string>({
      sourceIdentity: "video-crash",
      frameIndex: 4,
    });
    const onCrash = vi.fn();

    const client = new WorkbenchRenderWorkerClient({
      runtime,
      presentationController: controller,
      createWorker: () => workerRig.workerHandle,
      isolationScope: { crossOriginIsolated: false },
      callbacks: { onDeviceLossOrCrash: onCrash },
    });

    const started = await client.start({
      canvas: createFakeOffscreenCanvas(),
      domain: "2d-media",
      surfaceKind: "video",
    });
    expect(started.ok).toBe(true);

    const channel = createPairedFakeMessageChannel<
      DecodeWorkerToRenderWorkerMessage,
      RenderWorkerToDecodeWorkerMessage
    >();
    const tracker = new VideoFrameLeakTracker();
    client.attachDecodePort(channel.port2.port);

    const target = controller.getTarget();
    client.setTarget({
      target,
      overlayOnly: false,
      smoothing: true,
      enhanceParams: BASE_ENHANCE,
    });
    client.updateViewport({
      sourceIdentity: target.sourceIdentity,
      generation: target.generation,
      viewportRevision: target.viewportRevision,
      viewport: BASE_VIEWPORT,
      imageWidth: 1280,
      imageHeight: 720,
    });
    client.flushPendingViewport();
    client.syncOverlay({
      target,
      vectors: createMinimalPackedVectors(1),
      masks: null,
      imageWidth: 1280,
      imageHeight: 720,
    });

    const vf = tracker.create(target.sourceIdentity, target.generation, target.frameIndex);
    channel.port1.port.postMessage({
      kind: "decoded-video-frame",
      requestId: 1,
      sourceIdentity: target.sourceIdentity,
      generation: target.generation,
      frameIndex: target.frameIndex,
      width: 1280,
      height: 720,
      videoFrame: vf as unknown as VideoFrame,
    });
    workerRig.flushRaf();
    expect(tracker.liveCount()).toBe(0);
    expect(runtime.getStatus(true).allocatedVramBytes).toBe(12 * 1024 * 1024);

    workerRig.triggerCrash("worker-segfault");
    expect(onCrash).toHaveBeenCalledWith(expect.stringContaining("worker-segfault"));
    expect(workerRig.isTerminated()).toBe(true);
    expect(controller.isEditable()).toBe(false);
    expect(runtime.getCircuitState().kind).toBe("cooldown");
    expect(runtime.getHandoffTelemetry()).toMatchObject({
      activeDeviceCount: 0,
      peakActiveDevices: 1,
      retiredDomainBufferBytes: 0,
    });
    expect(runtime.getStatus(true).allocatedVramBytes).toBe(0);

    expect(await runtime.acquireExternalDomainLease("2d-media")).toBeNull();
    now += 31_000;
    const recoveredLease = await runtime.acquireExternalDomainLease("2d-media");
    expect(recoveredLease).not.toBeNull();
    runtime.confirmExternalDomainRetirement(recoveredLease!.generation);
    runtime.dispose();
    coordinator.dispose();
  });

  it("enforces full U3a out-of-order matrix across direct MessagePort (A->B->A, task switch 0->0, out-of-order overlay, paused resident reuse, device loss mid-submit)", async () => {
    const coordinator = createWorkbenchMediaBudget({ deviceMemory: 8 });
    const workerRig = createInProcessWorkerRig();
    const runtime = new WorkbenchGpuRuntime({ coordinator, gpu: workerRig.gpuHarness.gpu });
    const controller = new FramePresentationController<string>({
      sourceIdentity: "video-matrix",
      frameIndex: 10,
      overlayRevision: 1,
      viewportRevision: 1,
    });
    const acceptedConfirmations: PresentationConfirmation[] = [];
    const onPreciseFramePainted = vi.fn();

    const client = new WorkbenchRenderWorkerClient({
      runtime,
      presentationController: controller,
      createWorker: () => workerRig.workerHandle,
      isolationScope: { crossOriginIsolated: false },
      callbacks: {
        onPresented: (confirmation) => {
          const accepted = controller.acceptConfirmation(confirmation, {
            onPreciseFramePainted,
            pickSummary: {
              version: confirmation,
              resolveHit: () => `hit-g${confirmation.generation}-f${confirmation.frameIndex}`,
            },
          });
          if (accepted) acceptedConfirmations.push(confirmation);
        },
      },
    });

    expect(
      (
        await client.start({
          canvas: createFakeOffscreenCanvas(),
          domain: "2d-media",
          surfaceKind: "video",
        })
      ).ok,
    ).toBe(true);

    const channel = createPairedFakeMessageChannel<
      DecodeWorkerToRenderWorkerMessage,
      RenderWorkerToDecodeWorkerMessage
    >();
    const tracker = new VideoFrameLeakTracker();
    client.attachDecodePort(channel.port2.port);

    const tA1 = controller.getTarget();
    const tB = controller.advanceGeneration({
      sourceIdentity: "video-matrix",
      frameIndex: 20,
      reason: "seek",
      overlayRevision: 2,
      viewportRevision: 2,
    });
    const tA2 = controller.advanceGeneration({
      sourceIdentity: "video-matrix",
      frameIndex: 10,
      reason: "seek",
      overlayRevision: 3,
      viewportRevision: 3,
    });

    client.setTarget({
      target: tA2,
      overlayOnly: false,
      smoothing: true,
      enhanceParams: BASE_ENHANCE,
    });
    client.updateViewport({
      sourceIdentity: tA2.sourceIdentity,
      generation: tA2.generation,
      viewportRevision: tA2.viewportRevision,
      viewport: BASE_VIEWPORT,
      imageWidth: 1280,
      imageHeight: 720,
    });
    client.flushPendingViewport();
    client.syncOverlay({
      target: { ...tA2, overlayRevision: 2 },
      vectors: createMinimalPackedVectors(2),
      masks: null,
      imageWidth: 1280,
      imageHeight: 720,
    });

    const staleFrameA1 = tracker.create(tA1.sourceIdentity, tA1.generation, tA1.frameIndex);
    channel.port1.port.postMessage({
      kind: "decoded-video-frame",
      requestId: 1,
      sourceIdentity: tA1.sourceIdentity,
      generation: tA1.generation,
      frameIndex: tA1.frameIndex,
      width: 1280,
      height: 720,
      videoFrame: staleFrameA1 as unknown as VideoFrame,
    });
    expect(staleFrameA1.closed).toBe(true);

    const staleFrameB = tracker.create(tB.sourceIdentity, tB.generation, tB.frameIndex);
    channel.port1.port.postMessage({
      kind: "decoded-video-frame",
      requestId: 2,
      sourceIdentity: tB.sourceIdentity,
      generation: tB.generation,
      frameIndex: tB.frameIndex,
      width: 1280,
      height: 720,
      videoFrame: staleFrameB as unknown as VideoFrame,
    });
    expect(staleFrameB.closed).toBe(true);

    const freshFrameA2 = tracker.create(tA2.sourceIdentity, tA2.generation, tA2.frameIndex);
    channel.port1.port.postMessage({
      kind: "decoded-video-frame",
      requestId: 3,
      sourceIdentity: tA2.sourceIdentity,
      generation: tA2.generation,
      frameIndex: tA2.frameIndex,
      width: 1280,
      height: 720,
      videoFrame: freshFrameA2 as unknown as VideoFrame,
    });
    workerRig.flushRaf();
    expect(acceptedConfirmations).toHaveLength(0);
    expect(controller.isEditable()).toBe(false);

    client.syncOverlay({
      target: tA2,
      vectors: createMinimalPackedVectors(3),
      masks: null,
      imageWidth: 1280,
      imageHeight: 720,
    });
    const freshFrameA2Retry = tracker.create(tA2.sourceIdentity, tA2.generation, tA2.frameIndex);
    channel.port1.port.postMessage({
      kind: "decoded-video-frame",
      requestId: 4,
      sourceIdentity: tA2.sourceIdentity,
      generation: tA2.generation,
      frameIndex: tA2.frameIndex,
      width: 1280,
      height: 720,
      videoFrame: freshFrameA2Retry as unknown as VideoFrame,
    });
    workerRig.flushRaf();

    expect(acceptedConfirmations).toHaveLength(1);
    expect(acceptedConfirmations[0]).toMatchObject({
      sourceIdentity: "video-matrix",
      generation: tA2.generation,
      frameIndex: 10,
      overlayRevision: 3,
      viewportRevision: 3,
    });
    expect(controller.isEditable()).toBe(true);
    expect(controller.pickImmediateAtClient(10, 10, CONTAINER_RECT)).toBe(
      `hit-g${tA2.generation}-f10`,
    );

    const tPan = controller.updateViewport();
    client.setTarget({
      target: tPan,
      overlayOnly: false,
      smoothing: true,
      enhanceParams: BASE_ENHANCE,
    });
    client.updateViewport({
      sourceIdentity: tPan.sourceIdentity,
      generation: tPan.generation,
      viewportRevision: tPan.viewportRevision,
      viewport: { ...BASE_VIEWPORT, panX: 64, scale: 2 },
      imageWidth: 1280,
      imageHeight: 720,
    });
    client.flushPendingViewport();
    workerRig.flushRaf();

    expect(acceptedConfirmations).toHaveLength(2);
    expect(
      workerRig.renderedFrames[workerRig.renderedFrames.length - 1]?.retainedToken,
    ).not.toBeNull();
    expect(controller.isEditable()).toBe(true);

    const tTaskB = controller.advanceGeneration({
      sourceIdentity: "task-B",
      frameIndex: 10,
      reason: "source-switch",
      overlayRevision: 4,
      viewportRevision: 1,
    });
    expect(controller.isEditable()).toBe(false);
    expect(controller.pickImmediateAtClient(10, 10, CONTAINER_RECT)).toBeNull();

    client.setTarget({
      target: tTaskB,
      overlayOnly: false,
      smoothing: true,
      enhanceParams: BASE_ENHANCE,
    });
    client.updateViewport({
      sourceIdentity: tTaskB.sourceIdentity,
      generation: tTaskB.generation,
      viewportRevision: tTaskB.viewportRevision,
      viewport: BASE_VIEWPORT,
      imageWidth: 1280,
      imageHeight: 720,
    });
    client.flushPendingViewport();
    client.syncOverlay({
      target: tTaskB,
      vectors: createMinimalPackedVectors(4),
      masks: null,
      imageWidth: 1280,
      imageHeight: 720,
    });

    const taskBFrame = tracker.create(tTaskB.sourceIdentity, tTaskB.generation, tTaskB.frameIndex);
    channel.port1.port.postMessage({
      kind: "decoded-video-frame",
      requestId: 5,
      sourceIdentity: tTaskB.sourceIdentity,
      generation: tTaskB.generation,
      frameIndex: tTaskB.frameIndex,
      width: 1280,
      height: 720,
      videoFrame: taskBFrame as unknown as VideoFrame,
    });
    workerRig.flushRaf();
    expect(acceptedConfirmations).toHaveLength(3);
    expect(acceptedConfirmations[2]?.sourceIdentity).toBe("task-B");
    expect(controller.pickImmediateAtClient(10, 10, CONTAINER_RECT)).toBe(
      `hit-g${tTaskB.generation}-f10`,
    );

    const retired = await client.retire("test-complete");
    expect(retired).toBe(true);
    expect(tracker.liveCount()).toBe(0);
    expect(runtime.getHandoffTelemetry().retiredDomainBufferBytes).toBe(0);
    runtime.dispose();
    coordinator.dispose();
  });

  it("passes deterministic seeded 200-step random seek stress test with exact version match and 0 leaked VideoFrames", async () => {
    const rng = createSeededRng(0x55336221);
    const coordinator = createWorkbenchMediaBudget({ deviceMemory: 8 });
    const workerRig = createInProcessWorkerRig();
    const runtime = new WorkbenchGpuRuntime({ coordinator, gpu: workerRig.gpuHarness.gpu });
    const controller = new FramePresentationController<string>({
      sourceIdentity: "task-0",
      frameIndex: 0,
      overlayRevision: 1,
      viewportRevision: 1,
    });
    const tracker = new VideoFrameLeakTracker();
    let confirmedCount = 0;

    const client = new WorkbenchRenderWorkerClient({
      runtime,
      presentationController: controller,
      createWorker: () => workerRig.workerHandle,
      isolationScope: { crossOriginIsolated: false },
      callbacks: {
        onPresented: (confirmation) => {
          const ok = controller.acceptConfirmation(confirmation);
          if (ok) {
            confirmedCount += 1;
            expect(confirmation.sourceIdentity).toBe(controller.getTarget().sourceIdentity);
            expect(confirmation.generation).toBe(controller.getTarget().generation);
            expect(confirmation.frameIndex).toBe(controller.getTarget().frameIndex);
            expect(confirmation.overlayRevision).toBe(controller.getTarget().overlayRevision);
            expect(confirmation.viewportRevision).toBe(controller.getTarget().viewportRevision);
          }
        },
      },
    });

    expect(
      (
        await client.start({
          canvas: createFakeOffscreenCanvas(),
          domain: "2d-media",
          surfaceKind: "video",
        })
      ).ok,
    ).toBe(true);

    const channel = createPairedFakeMessageChannel<
      DecodeWorkerToRenderWorkerMessage,
      RenderWorkerToDecodeWorkerMessage
    >();
    client.attachDecodePort(channel.port2.port);

    let nextRequestId = 1;
    let overlayRev = 1;
    const sources = ["task-0", "task-1", "task-2"];

    for (let step = 0; step < 200; step += 1) {
      const roll = rng();
      const prevTarget = controller.getTarget();
      let target: PresentationTarget;

      if (roll < 0.55) {
        const nextFrame = Math.floor(rng() * 120);
        overlayRev += 1;
        target = controller.advanceGeneration({
          sourceIdentity: prevTarget.sourceIdentity,
          frameIndex: nextFrame,
          reason: "seek",
          overlayRevision: overlayRev,
          viewportRevision: 1,
        });
      } else if (roll < 0.72) {
        const nextSource = sources[Math.floor(rng() * sources.length)]!;
        const nextFrame = Math.floor(rng() * 15);
        overlayRev += 1;
        target = controller.advanceGeneration({
          sourceIdentity: nextSource,
          frameIndex: nextFrame,
          reason: "source-switch",
          overlayRevision: overlayRev,
          viewportRevision: 1,
        });
      } else if (roll < 0.88) {
        target = controller.updateViewport();
      } else {
        overlayRev += 1;
        target = controller.updateOverlay(overlayRev);
      }

      const panX = Math.round((rng() - 0.5) * 400);
      const panY = Math.round((rng() - 0.5) * 400);
      const scale = 0.5 + rng() * 3;
      const vp: GpuViewportTransform = {
        canvasWidth: 800,
        canvasHeight: 600,
        dpr: 1,
        panX,
        panY,
        scale,
      };

      client.setTarget({
        target,
        overlayOnly: false,
        smoothing: true,
        enhanceParams: BASE_ENHANCE,
      });
      client.updateViewport({
        sourceIdentity: target.sourceIdentity,
        generation: target.generation,
        viewportRevision: target.viewportRevision,
        viewport: vp,
        imageWidth: 1280,
        imageHeight: 720,
      });
      client.flushPendingViewport();
      client.syncOverlay({
        target,
        vectors: createMinimalPackedVectors(target.overlayRevision),
        masks: null,
        imageWidth: 1280,
        imageHeight: 720,
      });

      if (rng() < 0.35 && prevTarget.generation < target.generation) {
        const lateStale = tracker.create(
          prevTarget.sourceIdentity,
          prevTarget.generation,
          prevTarget.frameIndex,
        );
        channel.port1.port.postMessage({
          kind: "decoded-video-frame",
          requestId: nextRequestId++,
          sourceIdentity: prevTarget.sourceIdentity,
          generation: prevTarget.generation,
          frameIndex: prevTarget.frameIndex,
          width: 1280,
          height: 720,
          videoFrame: lateStale as unknown as VideoFrame,
        });
      }

      const needsNewFrame =
        controller.getResidentBase() === null ||
        controller.getResidentBase()?.generation !== target.generation;
      if (needsNewFrame) {
        if (rng() < 0.25) {
          const supersededFrame = tracker.create(
            target.sourceIdentity,
            target.generation,
            target.frameIndex,
          );
          channel.port1.port.postMessage({
            kind: "decoded-video-frame",
            requestId: nextRequestId++,
            sourceIdentity: target.sourceIdentity,
            generation: target.generation,
            frameIndex: target.frameIndex,
            width: 1280,
            height: 720,
            videoFrame: supersededFrame as unknown as VideoFrame,
          });
        }
        const currentFrame = tracker.create(
          target.sourceIdentity,
          target.generation,
          target.frameIndex,
        );
        channel.port1.port.postMessage({
          kind: "decoded-video-frame",
          requestId: nextRequestId++,
          sourceIdentity: target.sourceIdentity,
          generation: target.generation,
          frameIndex: target.frameIndex,
          width: 1280,
          height: 720,
          videoFrame: currentFrame as unknown as VideoFrame,
        });
      }

      if (rng() > 0.15 || step === 199) {
        workerRig.flushRaf();
      }
    }

    workerRig.flushRaf();
    workerRig.flushRaf();

    expect(confirmedCount).toBeGreaterThan(100);
    expect(controller.isEditable()).toBe(true);
    expect(controller.getConfirmedVersion()).toMatchObject(controller.getTarget());
    expect(tracker.liveCount()).toBe(0);
    expect(workerRig.host.getVideoFrameStats().liveEstimate).toBe(0);

    const retired = await client.retire("stress-done");
    expect(retired).toBe(true);
    expect(tracker.liveCount()).toBe(0);
    for (const frame of tracker.all) {
      expect(frame.closed).toBe(true);
      expect(frame.closeCount).toBe(1);
    }

    runtime.dispose();
    coordinator.dispose();
  });

  it("enforces bounded backpressure (1 in-flight + 1 pending) and deterministic .close() across stale, superseded, cancel, send failure, render error, port close, and retirement", () => {
    const tracker = new VideoFrameLeakTracker();
    const queue = new BoundedVideoFrameSlotQueue();
    queue.setActiveTarget("vid-1", 5);

    const fStale = tracker.create("vid-1", 4, 1);
    const staleRes = queue.enqueue({
      requestId: 1,
      sourceIdentity: "vid-1",
      generation: 4,
      frameIndex: 1,
      width: 640,
      height: 360,
      videoFrame: fStale as unknown as VideoFrame,
    });
    expect(staleRes.accepted).toBe(false);
    expect(fStale.closed).toBe(true);

    const fInFlight = tracker.create("vid-1", 5, 2);
    expect(
      queue.enqueue({
        requestId: 2,
        sourceIdentity: "vid-1",
        generation: 5,
        frameIndex: 2,
        width: 640,
        height: 360,
        videoFrame: fInFlight as unknown as VideoFrame,
      }).accepted,
    ).toBe(true);
    const promoted = queue.promoteNextForSubmit();
    expect(promoted?.requestId).toBe(2);
    expect(queue.getAvailableSlots()).toBe(1);

    const fPending1 = tracker.create("vid-1", 5, 3);
    expect(
      queue.enqueue({
        requestId: 3,
        sourceIdentity: "vid-1",
        generation: 5,
        frameIndex: 3,
        width: 640,
        height: 360,
        videoFrame: fPending1 as unknown as VideoFrame,
      }).availableSlots,
    ).toBe(0);

    const fPending2 = tracker.create("vid-1", 6, 4);
    const supRes = queue.enqueue({
      requestId: 4,
      sourceIdentity: "vid-1",
      generation: 6,
      frameIndex: 4,
      width: 640,
      height: 360,
      videoFrame: fPending2 as unknown as VideoFrame,
    });
    expect(supRes).toMatchObject({
      accepted: true,
      outcome: "superseded-previous",
      supersededRequestId: 3,
      availableSlots: 0,
    });
    expect(fPending1.closed).toBe(true);
    expect(fPending2.closed).toBe(false);

    expect(queue.cancelMatching("vid-1", 6)).toEqual([4]);
    expect(fPending2.closed).toBe(true);

    expect(queue.completeInFlight(2, "render-error")).toBe(true);
    expect(fInFlight.closed).toBe(true);

    const fPortClose = tracker.create("vid-1", 6, 5);
    queue.enqueue({
      requestId: 5,
      sourceIdentity: "vid-1",
      generation: 6,
      frameIndex: 5,
      width: 640,
      height: 360,
      videoFrame: fPortClose as unknown as VideoFrame,
    });
    expect(queue.drainAndClose("port-closed", false)).toEqual([5]);
    expect(fPortClose.closed).toBe(true);

    const fRetire = tracker.create("vid-1", 6, 6);
    queue.enqueue({
      requestId: 6,
      sourceIdentity: "vid-1",
      generation: 6,
      frameIndex: 6,
      width: 640,
      height: 360,
      videoFrame: fRetire as unknown as VideoFrame,
    });
    expect(queue.drainAndClose("retiring", true)).toEqual([6]);
    expect(fRetire.closed).toBe(true);

    const fAfterRetire = tracker.create("vid-1", 7, 7);
    expect(
      queue.enqueue({
        requestId: 7,
        sourceIdentity: "vid-1",
        generation: 7,
        frameIndex: 7,
        width: 640,
        height: 360,
        videoFrame: fAfterRetire as unknown as VideoFrame,
      }).outcome,
    ).toBe("dropped-retiring");
    expect(fAfterRetire.closed).toBe(true);

    const fSendFail = tracker.create("vid-1", 7, 8);
    const transferRes = safeTransferVideoFrame(
      () => {
        throw new Error("DataCloneError");
      },
      fSendFail as unknown as VideoFrame,
    );
    expect(transferRes).toEqual({ ok: false, closedBySender: true });
    expect(fSendFail.closed).toBe(true);

    const senderBp = createDirectDecodePortBackpressureController(1);
    const sentItems: number[] = [];
    const fS1 = tracker.create("vid-2", 1, 10);
    const fS2 = tracker.create("vid-2", 2, 11);
    const fS3 = tracker.create("vid-2", 3, 12);
    expect(
      senderBp.enqueueOrSend(
        {
          requestId: 101,
          sourceIdentity: "vid-2",
          generation: 1,
          frameIndex: 10,
          width: 640,
          height: 360,
          videoFrame: fS1 as unknown as VideoFrame,
        },
        (item) => {
          sentItems.push(item.requestId);
          item.videoFrame.close();
          return true;
        },
      ).sent,
    ).toBe(true);
    expect(senderBp.availableCredits).toBe(0);

    const q2 = senderBp.enqueueOrSend(
      {
        requestId: 102,
        sourceIdentity: "vid-2",
        generation: 2,
        frameIndex: 11,
        width: 640,
        height: 360,
        videoFrame: fS2 as unknown as VideoFrame,
      },
      () => true,
    );
    expect(q2.queued).toBe(true);
    expect(senderBp.pendingCount).toBe(1);

    const q3 = senderBp.enqueueOrSend(
      {
        requestId: 103,
        sourceIdentity: "vid-2",
        generation: 3,
        frameIndex: 12,
        width: 640,
        height: 360,
        videoFrame: fS3 as unknown as VideoFrame,
      },
      () => true,
    );
    expect(q3).toMatchObject({ queued: true, supersededRequestId: 102 });
    expect(fS2.closed).toBe(true);
    expect(fS3.closed).toBe(false);

    senderBp.applyCredit(1);
    const flushed = senderBp.flush((item) => {
      sentItems.push(item.requestId);
      item.videoFrame.close();
      return true;
    });
    expect(flushed).toBe(1);
    expect(sentItems).toEqual([101, 103]);
    expect(tracker.liveCount()).toBe(0);
    expect(queue.getStats()).toMatchObject({
      liveEstimate: 0,
      droppedStale: 1,
      droppedSuperseded: 1,
      droppedCancelled: 1,
      droppedRenderError: 1,
      droppedPortClosed: 1,
      droppedRetiring: 2,
    });
  });

  it("coalesces postMessage viewports by default and uses SharedArrayBuffer Atomics seqlock only when crossOriginIsolated", async () => {
    const noIso = createViewportSeqlockBuffer({
      crossOriginIsolated: false,
      SharedArrayBuffer,
      Atomics,
    });
    expect(noIso).toBeNull();

    const withIso = createViewportSeqlockBuffer({
      crossOriginIsolated: true,
      SharedArrayBuffer,
      Atomics,
    });
    expect(withIso).not.toBeNull();

    const header = new Int32Array(withIso!.buffer, 0, 4);
    Atomics.store(header, 0, 1);
    expect(readViewportSeqlock(withIso!.buffer, 4)).toBeNull();

    writeViewportSeqlock(withIso!.buffer, {
      generation: 3,
      frameIndex: 9,
      viewportRevision: 7,
      panX: 123.5,
      panY: -45.25,
      scale: 2.5,
      canvasWidth: 1920,
      canvasHeight: 1080,
      dpr: 2,
      imageWidth: 3840,
      imageHeight: 2160,
    });
    expect(readViewportSeqlock(withIso!.buffer)).toEqual({
      generation: 3,
      frameIndex: 9,
      viewportRevision: 7,
      panX: 123.5,
      panY: -45.25,
      scale: 2.5,
      canvasWidth: 1920,
      canvasHeight: 1080,
      dpr: 2,
      imageWidth: 3840,
      imageHeight: 2160,
    });

    const coordinator = createWorkbenchMediaBudget({ deviceMemory: 8 });
    const rigPost = createInProcessWorkerRig();
    const runtimePost = new WorkbenchGpuRuntime({ coordinator, gpu: rigPost.gpuHarness.gpu });
    const flushQueue: Array<() => void> = [];
    const clientPost = new WorkbenchRenderWorkerClient({
      runtime: runtimePost,
      createWorker: () => rigPost.workerHandle,
      isolationScope: { crossOriginIsolated: false, SharedArrayBuffer, Atomics },
      scheduleViewportFlush: (fn) => {
        flushQueue.push(fn);
      },
    });
    await clientPost.start({
      canvas: createFakeOffscreenCanvas(),
      domain: "2d-media",
      surfaceKind: "image",
    });
    expect(clientPost.getViewportTransport()).toBe("post-message");
    for (let i = 1; i <= 40; i += 1) {
      clientPost.updateViewport({
        sourceIdentity: "img-1",
        generation: 1,
        viewportRevision: i,
        viewport: { ...BASE_VIEWPORT, panX: i * 10 },
        imageWidth: 1920,
        imageHeight: 1080,
      });
    }
    expect(clientPost.getViewportTransportStats().postedViewportMessages).toBe(0);
    flushQueue.shift()?.();
    expect(clientPost.getViewportTransportStats().postedViewportMessages).toBe(1);
    const updateMsg = rigPost.messagesToWorker.find((m) => m.kind === "update-viewport");
    expect(updateMsg).toMatchObject({
      kind: "update-viewport",
      envelope: { viewportRevision: 40, viewport: { panX: 400 } },
    });
    await clientPost.retire("done");
    runtimePost.dispose();

    const rigSab = createInProcessWorkerRig();
    const runtimeSab = new WorkbenchGpuRuntime({ coordinator, gpu: rigSab.gpuHarness.gpu });
    const sabConfirmations: PresentationConfirmation[] = [];
    const clientSab = new WorkbenchRenderWorkerClient({
      runtime: runtimeSab,
      createWorker: () => rigSab.workerHandle,
      isolationScope: { crossOriginIsolated: true, SharedArrayBuffer, Atomics },
      callbacks: {
        onPresented: (confirmation) => sabConfirmations.push(confirmation),
      },
    });
    const sabStart = await clientSab.start({
      canvas: createFakeOffscreenCanvas(),
      domain: "2d-media",
      surfaceKind: "image",
    });
    expect(sabStart.ok).toBe(true);
    expect(clientSab.getViewportTransport()).toBe("shared-array-buffer");

    const sabTarget: PresentationTarget = {
      sourceIdentity: "img-sab",
      generation: 1,
      frameIndex: 0,
      overlayRevision: 1,
      viewportRevision: 5,
    };
    clientSab.setTarget({
      target: sabTarget,
      overlayOnly: false,
      smoothing: true,
      enhanceParams: BASE_ENHANCE,
    });
    clientSab.syncOverlay({
      target: sabTarget,
      vectors: createMinimalPackedVectors(1),
      masks: null,
      imageWidth: 1920,
      imageHeight: 1080,
    });
    clientSab.submitImageFrame({
      sourceIdentity: sabTarget.sourceIdentity,
      generation: sabTarget.generation,
      frameIndex: 0,
      baseImage: null,
      imageWidth: 1920,
      imageHeight: 1080,
      tiles: [],
      rasterFrame: null,
      residentToken: "sab-img-1",
    });
    for (let rev = 1; rev <= 5; rev += 1) {
      clientSab.updateViewport({
        sourceIdentity: sabTarget.sourceIdentity,
        generation: sabTarget.generation,
        viewportRevision: rev,
        viewport: { ...BASE_VIEWPORT, panX: rev * 25 },
        imageWidth: 1920,
        imageHeight: 1080,
      });
    }
    rigSab.flushRaf();

    expect(clientSab.getViewportTransportStats()).toEqual({
      transport: "shared-array-buffer",
      postedViewportMessages: 0,
      seqlockWrites: 5,
    });
    expect(sabConfirmations).toHaveLength(1);
    expect(sabConfirmations[0]?.viewportRevision).toBe(5);
    expect(rigSab.renderedFrames[0]?.viewport.panX).toBe(125);

    await clientSab.retire("done");
    runtimeSab.dispose();
    coordinator.dispose();
  });

  it("supports unenhanced playback overlayOnly path and requires fresh confirmation after pause toggle", async () => {
    const coordinator = createWorkbenchMediaBudget({ deviceMemory: 8 });
    const workerRig = createInProcessWorkerRig();
    const runtime = new WorkbenchGpuRuntime({ coordinator, gpu: workerRig.gpuHarness.gpu });
    const controller = new FramePresentationController<string>({
      sourceIdentity: "video-play",
      frameIndex: 12,
      overlayRevision: 1,
      viewportRevision: 1,
    });
    const presented: Array<{ overlayOnly: boolean; confirmation: PresentationConfirmation }> = [];

    const client = new WorkbenchRenderWorkerClient({
      runtime,
      presentationController: controller,
      createWorker: () => workerRig.workerHandle,
      isolationScope: { crossOriginIsolated: false },
      callbacks: {
        onPresented: (confirmation, meta) => {
          controller.acceptConfirmation(confirmation);
          presented.push({ overlayOnly: meta.overlayOnly, confirmation });
        },
      },
    });

    await client.start({
      canvas: createFakeOffscreenCanvas(),
      domain: "2d-media",
      surfaceKind: "video",
    });

    const playTarget = controller.getTarget();
    client.setTarget({
      target: playTarget,
      overlayOnly: true,
      smoothing: true,
      enhanceParams: BASE_ENHANCE,
    });
    client.updateViewport({
      sourceIdentity: playTarget.sourceIdentity,
      generation: playTarget.generation,
      viewportRevision: playTarget.viewportRevision,
      viewport: BASE_VIEWPORT,
      imageWidth: 1280,
      imageHeight: 720,
    });
    client.flushPendingViewport();
    client.syncOverlay({
      target: playTarget,
      vectors: createMinimalPackedVectors(1),
      masks: null,
      imageWidth: 1280,
      imageHeight: 720,
    });
    workerRig.flushRaf();

    expect(presented).toHaveLength(1);
    expect(presented[0]?.overlayOnly).toBe(true);
    expect(workerRig.renderedFrames[0]?.overlayOnly).toBe(true);

    const pausedTarget = controller.advanceGeneration({
      sourceIdentity: "video-play",
      frameIndex: 12,
      reason: "playback-toggle",
      overlayRevision: 2,
      viewportRevision: 1,
    });
    expect(controller.isEditable()).toBe(false);

    client.setTarget({
      target: pausedTarget,
      overlayOnly: false,
      smoothing: true,
      enhanceParams: BASE_ENHANCE,
    });
    client.updateViewport({
      sourceIdentity: pausedTarget.sourceIdentity,
      generation: pausedTarget.generation,
      viewportRevision: pausedTarget.viewportRevision,
      viewport: BASE_VIEWPORT,
      imageWidth: 1280,
      imageHeight: 720,
    });
    client.flushPendingViewport();
    client.syncOverlay({
      target: pausedTarget,
      vectors: createMinimalPackedVectors(2),
      masks: null,
      imageWidth: 1280,
      imageHeight: 720,
    });
    workerRig.flushRaf();
    expect(controller.isEditable()).toBe(false);

    const channel = createPairedFakeMessageChannel<
      DecodeWorkerToRenderWorkerMessage,
      RenderWorkerToDecodeWorkerMessage
    >();
    const tracker = new VideoFrameLeakTracker();
    client.attachDecodePort(channel.port2.port);
    const pausedFrame = tracker.create(
      pausedTarget.sourceIdentity,
      pausedTarget.generation,
      pausedTarget.frameIndex,
    );
    channel.port1.port.postMessage({
      kind: "decoded-video-frame",
      requestId: 1,
      sourceIdentity: pausedTarget.sourceIdentity,
      generation: pausedTarget.generation,
      frameIndex: pausedTarget.frameIndex,
      width: 1280,
      height: 720,
      videoFrame: pausedFrame as unknown as VideoFrame,
    });
    workerRig.flushRaf();

    expect(controller.isEditable()).toBe(true);
    expect(presented).toHaveLength(2);
    expect(presented[1]?.overlayOnly).toBe(false);
    expect(presented[1]?.confirmation.residentToken).toBe(1);
    expect(tracker.liveCount()).toBe(0);

    await client.retire("done");
    runtime.dispose();
    coordinator.dispose();
  });

  it("uploads distinct equal-dimension ImageBitmaps for consecutive video frames in WorkbenchRenderWorkerHost", async () => {
    const g = globalThis as Record<string, unknown>;
    if (!g.GPUBufferUsage) g.GPUBufferUsage = GPU_BUFFER_USAGE;
    if (!g.GPUTextureUsage) g.GPUTextureUsage = GPU_TEXTURE_USAGE;
    if (!g.GPUShaderStage) g.GPUShaderStage = GPU_SHADER_STAGE;
    if (!g.GPUMapMode) g.GPUMapMode = GPU_MAP_MODE;

    class FakeImageBitmap {
      readonly width: number;
      readonly height: number;
      readonly close = vi.fn();
      constructor(width: number, height: number) {
        this.width = width;
        this.height = height;
      }
    }
    vi.stubGlobal("ImageBitmap", FakeImageBitmap);

    const copyExternalImageToTexture = vi.fn();
    const makeRealMockDevice = () =>
      ({
        features: new Set(["core-features-and-limits"]),
        limits: {
          maxTextureDimension2D: 8192,
          maxTextureArrayLayers: 256,
          maxStorageBufferBindingSize: 512 * 1024 * 1024,
          maxBufferSize: 1024 * 1024 * 1024,
        },
        lost: new Promise<GPUDeviceLostInfo>(() => {}),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        destroy: vi.fn(),
        createTexture: vi.fn(() => ({
          createView: vi.fn(() => ({})),
          destroy: vi.fn(),
        })),
        createBuffer: vi.fn(() => ({
          destroy: vi.fn(),
          mapAsync: vi.fn(async () => {}),
          getMappedRange: vi.fn(() => new ArrayBuffer(256)),
          unmap: vi.fn(),
        })),
        createSampler: vi.fn(() => ({})),
        createShaderModule: vi.fn(() => ({})),
        createBindGroupLayout: vi.fn(() => ({})),
        createPipelineLayout: vi.fn(() => ({})),
        createRenderPipeline: vi.fn(() => ({})),
        createComputePipeline: vi.fn(() => ({})),
        createBindGroup: vi.fn(() => ({})),
        createCommandEncoder: vi.fn(() => ({
          beginRenderPass: vi.fn(() => ({
            setPipeline: vi.fn(),
            setBindGroup: vi.fn(),
            draw: vi.fn(),
            end: vi.fn(),
          })),
          beginComputePass: vi.fn(() => ({
            setPipeline: vi.fn(),
            setBindGroup: vi.fn(),
            dispatchWorkgroups: vi.fn(),
            end: vi.fn(),
          })),
          finish: vi.fn(() => ({})),
        })),
        queue: {
          copyExternalImageToTexture,
          writeBuffer: vi.fn(),
          submit: vi.fn(),
          onSubmittedWorkDone: vi.fn(async () => {}),
        },
      }) as unknown as GPUDevice;

    const realDevice = makeRealMockDevice();
    const realAdapter = {
      info: {
        vendor: "nvidia",
        architecture: "ampere",
        device: "rtx-3090",
        description: "RTX 3090",
        isFallbackAdapter: false,
      },
      features: new Set(["core-features-and-limits"]),
      limits: {
        maxTextureDimension2D: 8192,
        maxTextureArrayLayers: 256,
        maxStorageBufferBindingSize: 512 * 1024 * 1024,
        maxBufferSize: 1024 * 1024 * 1024,
      },
      requestDevice: vi.fn(async () => realDevice),
    } as unknown as GPUAdapter;

    const rafQueue = new Map<number, FrameRequestCallback>();
    let nextRaf = 1;
    const posted: RenderWorkerToMainMessage[] = [];
    const host = new WorkbenchRenderWorkerHost({
      gpu: {
        requestAdapter: vi.fn(async () => realAdapter),
        getPreferredCanvasFormat: () => "rgba8unorm",
      },
      requestAnimationFrame: (cb) => {
        const id = nextRaf++;
        rafQueue.set(id, cb);
        return id;
      },
      cancelAnimationFrame: (id) => {
        rafQueue.delete(id);
      },
      postMessage: (msg) => {
        posted.push(msg);
      },
      createRenderer: (resHost, session, canvas) =>
        new WebGpuClaheSurfaceRenderer(resHost, session, canvas),
      createVectorMaskPass: () =>
        ({
          syncScene() {},
          hasDrawablePrimitives: () => false,
          prepareColorOverlay: () => false,
          encodeColorOverlayIntoPass() {},
          dispose() {},
        }) as unknown as WorkerVectorMaskPassLike,
      createPicker: () => ({
        invalidateHoverCache() {},
        async prepareViewport() {},
        async pickAtScreenPoint() {
          return { annotationId: null, rawPickId: 0, latencyMs: 0, source: "r32uint-gpu" };
        },
        dispose() {},
      }),
    });

    const surfaceTexture = realDevice.createTexture({
      size: [800, 600],
      format: "rgba8unorm",
      usage: GPU_TEXTURE_USAGE.RENDER_ATTACHMENT,
    });
    const fakeCanvas = {
      width: 800,
      height: 600,
      getContext: () => ({
        configure: vi.fn(),
        getCurrentTexture: () => surfaceTexture,
      }),
    } as unknown as OffscreenCanvas;

    try {
      host.handleMessage({
        kind: "init",
        leaseGeneration: 1,
        domain: "2d-media",
        surfaceKind: "video",
        canvas: fakeCanvas,
        viewportBuffer: null,
      });
      await vi.waitFor(() => {
        expect(posted.some((m) => m.kind === "ready")).toBe(true);
      });

      const flush = () => {
        const cbs = [...rafQueue.values()];
        rafQueue.clear();
        for (const cb of cbs) cb(16);
      };

      const target1: PresentationTarget = {
        sourceIdentity: "video-paused-1",
        generation: 1,
        frameIndex: 1,
        overlayRevision: 1,
        viewportRevision: 1,
      };
      const bmp1 = new FakeImageBitmap(640, 360) as unknown as ImageBitmap;
      host.handleMessage({
        kind: "set-target",
        leaseGeneration: 1,
        target: target1,
        overlayOnly: false,
        smoothing: true,
        enhanceParams: BASE_ENHANCE,
      });
      host.handleMessage({
        kind: "update-viewport",
        leaseGeneration: 1,
        envelope: {
          sourceIdentity: target1.sourceIdentity,
          generation: target1.generation,
          viewportRevision: target1.viewportRevision,
          viewport: BASE_VIEWPORT,
          imageWidth: 640,
          imageHeight: 360,
        },
      });
      host.handleMessage({
        kind: "sync-overlay",
        leaseGeneration: 1,
        envelope: {
          sourceIdentity: target1.sourceIdentity,
          generation: target1.generation,
          frameIndex: target1.frameIndex,
          overlayRevision: target1.overlayRevision,
          payload: { vectors: null, masks: null, imageWidth: 640, imageHeight: 360 },
        },
      });
      host.handleMessage({
        kind: "submit-image-frame",
        leaseGeneration: 1,
        sourceIdentity: target1.sourceIdentity,
        generation: target1.generation,
        frameIndex: target1.frameIndex,
        baseImage: bmp1,
        imageWidth: 640,
        imageHeight: 360,
        tiles: [],
        rasterFrame: null,
        residentToken: "paused:1",
      });
      flush();
      expect(copyExternalImageToTexture).toHaveBeenCalledTimes(1);

      const target2: PresentationTarget = {
        sourceIdentity: "video-paused-1",
        generation: 2,
        frameIndex: 2,
        overlayRevision: 1,
        viewportRevision: 1,
      };
      const bmp2 = new FakeImageBitmap(640, 360) as unknown as ImageBitmap;
      host.handleMessage({
        kind: "set-target",
        leaseGeneration: 1,
        target: target2,
        overlayOnly: false,
        smoothing: true,
        enhanceParams: BASE_ENHANCE,
      });
      expect(
        posted.some(
          (m) =>
            m.kind === "resident-invalidated" &&
            m.sourceIdentity === "video-paused-1" &&
            m.frameIndex === 1,
        ),
      ).toBe(true);
      host.handleMessage({
        kind: "update-viewport",
        leaseGeneration: 1,
        envelope: {
          sourceIdentity: target2.sourceIdentity,
          generation: target2.generation,
          viewportRevision: target2.viewportRevision,
          viewport: BASE_VIEWPORT,
          imageWidth: 640,
          imageHeight: 360,
        },
      });
      host.handleMessage({
        kind: "sync-overlay",
        leaseGeneration: 1,
        envelope: {
          sourceIdentity: target2.sourceIdentity,
          generation: target2.generation,
          frameIndex: target2.frameIndex,
          overlayRevision: target2.overlayRevision,
          payload: { vectors: null, masks: null, imageWidth: 640, imageHeight: 360 },
        },
      });
      host.handleMessage({
        kind: "submit-image-frame",
        leaseGeneration: 1,
        sourceIdentity: target2.sourceIdentity,
        generation: target2.generation,
        frameIndex: target2.frameIndex,
        baseImage: bmp2,
        imageWidth: 640,
        imageHeight: 360,
        tiles: [],
        rasterFrame: null,
        residentToken: "paused:2",
      });
      flush();
      expect(copyExternalImageToTexture).toHaveBeenCalledTimes(2);

      const target2Pan: PresentationTarget = { ...target2, viewportRevision: 2 };
      host.handleMessage({
        kind: "set-target",
        leaseGeneration: 1,
        target: target2Pan,
        overlayOnly: false,
        smoothing: true,
        enhanceParams: BASE_ENHANCE,
      });
      host.handleMessage({
        kind: "update-viewport",
        leaseGeneration: 1,
        envelope: {
          sourceIdentity: target2Pan.sourceIdentity,
          generation: target2Pan.generation,
          viewportRevision: target2Pan.viewportRevision,
          viewport: { ...BASE_VIEWPORT, panX: 40 },
          imageWidth: 640,
          imageHeight: 360,
        },
      });
      flush();
      expect(copyExternalImageToTexture).toHaveBeenCalledTimes(2);
      expect(posted.filter((m) => m.kind === "presented")).toHaveLength(3);

      host.handleMessage({ kind: "retire", leaseGeneration: 1, reason: "test-done" });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("retains pyramid HD tile entries across resident pan and overlay redraws and emits resident-invalidated if atlas tiles are evicted", async () => {
    const g = globalThis as Record<string, unknown>;
    if (!g.GPUBufferUsage) g.GPUBufferUsage = GPU_BUFFER_USAGE;
    if (!g.GPUTextureUsage) g.GPUTextureUsage = GPU_TEXTURE_USAGE;
    if (!g.GPUShaderStage) g.GPUShaderStage = GPU_SHADER_STAGE;
    if (!g.GPUMapMode) g.GPUMapMode = GPU_MAP_MODE;

    class FakeImageBitmap {
      readonly width: number;
      readonly height: number;
      readonly close = vi.fn();
      constructor(width: number, height: number) {
        this.width = width;
        this.height = height;
      }
    }
    vi.stubGlobal("ImageBitmap", FakeImageBitmap);

    const copyExternalImageToTexture = vi.fn();
    const realDevice = {
      features: new Set(["core-features-and-limits"]),
      limits: {
        maxTextureDimension2D: 8192,
        maxTextureArrayLayers: 256,
        maxStorageBufferBindingSize: 512 * 1024 * 1024,
        maxBufferSize: 1024 * 1024 * 1024,
      },
      lost: new Promise<GPUDeviceLostInfo>(() => {}),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      destroy: vi.fn(),
      createTexture: vi.fn(() => ({
        createView: vi.fn(() => ({})),
        destroy: vi.fn(),
      })),
      createBuffer: vi.fn(() => ({
        destroy: vi.fn(),
      })),
      createSampler: vi.fn(() => ({})),
      createShaderModule: vi.fn(() => ({})),
      createBindGroupLayout: vi.fn(() => ({})),
      createPipelineLayout: vi.fn(() => ({})),
      createRenderPipeline: vi.fn(() => ({})),
      createComputePipeline: vi.fn(() => ({})),
      createBindGroup: vi.fn(() => ({})),
      createCommandEncoder: vi.fn(() => ({
        beginRenderPass: vi.fn(() => ({
          setPipeline: vi.fn(),
          setBindGroup: vi.fn(),
          draw: vi.fn(),
          end: vi.fn(),
        })),
        beginComputePass: vi.fn(() => ({
          setPipeline: vi.fn(),
          setBindGroup: vi.fn(),
          dispatchWorkgroups: vi.fn(),
          end: vi.fn(),
        })),
        finish: vi.fn(() => ({})),
      })),
      queue: {
        copyExternalImageToTexture,
        writeBuffer: vi.fn(),
        submit: vi.fn(),
        onSubmittedWorkDone: vi.fn(async () => {}),
      },
    } as unknown as GPUDevice;

    const realAdapter = {
      info: {
        vendor: "nvidia",
        architecture: "ampere",
        device: "rtx-3090",
        description: "RTX 3090",
        isFallbackAdapter: false,
      },
      features: new Set(["core-features-and-limits"]),
      limits: {
        maxTextureDimension2D: 8192,
        maxTextureArrayLayers: 256,
        maxStorageBufferBindingSize: 512 * 1024 * 1024,
        maxBufferSize: 1024 * 1024 * 1024,
      },
      requestDevice: vi.fn(async () => realDevice),
    } as unknown as GPUAdapter;

    const rafQueue = new Map<number, FrameRequestCallback>();
    let nextRaf = 1;
    const posted: RenderWorkerToMainMessage[] = [];
    const seenRequests: WebGpuSurfaceFrame[] = [];
    let realRenderer: WebGpuClaheSurfaceRenderer | null = null;
    let evictAtlasFn: ((bytes: number) => number) | null = null;

    const host = new WorkbenchRenderWorkerHost({
      gpu: {
        requestAdapter: vi.fn(async () => realAdapter),
        getPreferredCanvasFormat: () => "rgba8unorm",
      },
      requestAnimationFrame: (cb) => {
        const id = nextRaf++;
        rafQueue.set(id, cb);
        return id;
      },
      cancelAnimationFrame: (id) => {
        rafQueue.delete(id);
      },
      postMessage: (msg) => {
        posted.push(msg);
      },
      createRenderer: (resHost, session, canvas) => {
        const wrappedHost = {
          ...resHost,
          registerTileAtlas: (evict: (targetBytes: number) => number) => {
            evictAtlasFn = evict;
            return resHost.registerTileAtlas(evict);
          },
          registerBuffers: () => resHost.registerBuffers("media", "2d-media"),
          recordFrameTelemetry: (m: Parameters<typeof resHost.recordFrameTelemetry>[0]) =>
            resHost.recordFrameTelemetry(m),
          recordVideoExternalTelemetry: (
            d: Parameters<typeof resHost.recordVideoExternalTelemetry>[0],
          ) => resHost.recordVideoExternalTelemetry(d),
        };
        realRenderer = new WebGpuClaheSurfaceRenderer(wrappedHost, session, canvas);
        return {
          renderFrame(request) {
            seenRequests.push(request);
            return realRenderer!.renderFrame(request);
          },
          hasRetainedExternalVideoFrame(src, token, w, h) {
            return realRenderer!.hasRetainedExternalVideoFrame(src, token, w, h);
          },
          dispose() {
            realRenderer?.dispose();
            realRenderer = null;
          },
        };
      },
      createVectorMaskPass: () =>
        ({
          syncScene() {},
          hasDrawablePrimitives: () => false,
          prepareColorOverlay: () => false,
          encodeColorOverlayIntoPass() {},
          dispose() {},
        }) as unknown as WorkerVectorMaskPassLike,
      createPicker: () => ({
        invalidateHoverCache() {},
        async prepareViewport() {},
        async pickAtScreenPoint() {
          return { annotationId: null, rawPickId: 0, latencyMs: 0, source: "r32uint-gpu" };
        },
        dispose() {},
      }),
    });

    const surfaceTexture = realDevice.createTexture({
      size: [800, 600],
      format: "rgba8unorm",
      usage: GPU_TEXTURE_USAGE.RENDER_ATTACHMENT,
    });
    const fakeCanvas = {
      width: 800,
      height: 600,
      getContext: () => ({
        configure: vi.fn(),
        getCurrentTexture: () => surfaceTexture,
      }),
    } as unknown as OffscreenCanvas;

    try {
      host.handleMessage({
        kind: "init",
        leaseGeneration: 1,
        domain: "2d-media",
        surfaceKind: "image",
        canvas: fakeCanvas,
        viewportBuffer: null,
      });
      await vi.waitFor(() => {
        expect(posted.some((m) => m.kind === "ready")).toBe(true);
      });

      const flush = () => {
        const cbs = [...rafQueue.values()];
        rafQueue.clear();
        for (const cb of cbs) cb(16);
      };

      const baseTarget: PresentationTarget = {
        sourceIdentity: "pyramid-img",
        generation: 1,
        frameIndex: 0,
        overlayRevision: 1,
        viewportRevision: 1,
      };
      const baseBmp = new FakeImageBitmap(512, 512) as unknown as ImageBitmap;
      const tileBmp = new FakeImageBitmap(256, 256) as unknown as ImageBitmap;

      host.handleMessage({
        kind: "set-target",
        leaseGeneration: 1,
        target: baseTarget,
        overlayOnly: false,
        smoothing: true,
        enhanceParams: BASE_ENHANCE,
      });
      host.handleMessage({
        kind: "update-viewport",
        leaseGeneration: 1,
        envelope: {
          sourceIdentity: baseTarget.sourceIdentity,
          generation: baseTarget.generation,
          viewportRevision: 1,
          viewport: BASE_VIEWPORT,
          imageWidth: 2048,
          imageHeight: 2048,
        },
      });
      host.handleMessage({
        kind: "sync-overlay",
        leaseGeneration: 1,
        envelope: {
          sourceIdentity: baseTarget.sourceIdentity,
          generation: baseTarget.generation,
          frameIndex: 0,
          overlayRevision: 1,
          payload: { vectors: null, masks: null, imageWidth: 2048, imageHeight: 2048 },
        },
      });
      host.handleMessage({
        kind: "submit-image-frame",
        leaseGeneration: 1,
        sourceIdentity: baseTarget.sourceIdentity,
        generation: baseTarget.generation,
        frameIndex: 0,
        baseImage: baseBmp,
        imageWidth: 2048,
        imageHeight: 2048,
        tiles: [
          {
            key: "L2:0:0",
            image: tileBmp,
            decodedWidth: 256,
            decodedHeight: 256,
            crop: { x: 0, y: 0, width: 256, height: 256 },
            world: { x: 0, y: 0, width: 1024, height: 1024 },
          },
        ],
        rasterFrame: null,
        residentToken: "img-res:1",
      });
      flush();

      expect((tileBmp as unknown as FakeImageBitmap).close).toHaveBeenCalledTimes(1);
      expect(copyExternalImageToTexture).toHaveBeenCalledTimes(2);
      expect(posted.filter((m) => m.kind === "presented")).toHaveLength(1);

      const panTarget: PresentationTarget = { ...baseTarget, viewportRevision: 2 };
      host.handleMessage({
        kind: "set-target",
        leaseGeneration: 1,
        target: panTarget,
        overlayOnly: false,
        smoothing: true,
        enhanceParams: BASE_ENHANCE,
      });
      host.handleMessage({
        kind: "update-viewport",
        leaseGeneration: 1,
        envelope: {
          sourceIdentity: panTarget.sourceIdentity,
          generation: panTarget.generation,
          viewportRevision: 2,
          viewport: { ...BASE_VIEWPORT, panX: 32 },
          imageWidth: 2048,
          imageHeight: 2048,
        },
      });
      flush();

      expect(posted.filter((m) => m.kind === "presented")).toHaveLength(2);
      expect(copyExternalImageToTexture).toHaveBeenCalledTimes(2);
      const panReq = seenRequests[1];
      expect(panReq && !("overlayOnly" in panReq) && panReq.tiles.map((t) => t.key)).toEqual([
        "L2:0:0",
      ]);

      const overlayTarget: PresentationTarget = { ...panTarget, overlayRevision: 2 };
      host.handleMessage({
        kind: "set-target",
        leaseGeneration: 1,
        target: overlayTarget,
        overlayOnly: false,
        smoothing: true,
        enhanceParams: BASE_ENHANCE,
      });
      host.handleMessage({
        kind: "sync-overlay",
        leaseGeneration: 1,
        envelope: {
          sourceIdentity: overlayTarget.sourceIdentity,
          generation: overlayTarget.generation,
          frameIndex: 0,
          overlayRevision: 2,
          payload: {
            vectors: {
              obbData: new ArrayBuffer(48),
              obbCount: 1,
              triData: new ArrayBuffer(0),
              triVertexCount: 0,
              segData: new ArrayBuffer(0),
              segCount: 0,
              circleData: new ArrayBuffer(0),
              circleCount: 0,
              maxDrawRank: 1,
              shapeCount: 1,
              recompiledShapeCount: 1,
              reusedShapeCount: 0,
              pickIdToAnnotationId: ["", "box-1"],
              revision: 2,
            },
            masks: null,
            imageWidth: 2048,
            imageHeight: 2048,
          },
        },
      });
      flush();

      expect(posted.filter((m) => m.kind === "presented")).toHaveLength(3);
      const overlayReq = seenRequests[2];
      expect(
        overlayReq && !("overlayOnly" in overlayReq) && overlayReq.tiles.map((t) => t.key),
      ).toEqual(["L2:0:0"]);

      expect(evictAtlasFn).not.toBeNull();
      evictAtlasFn!(1024 * 1024 * 1024);

      const postEvictTarget: PresentationTarget = { ...overlayTarget, viewportRevision: 3 };
      host.handleMessage({
        kind: "set-target",
        leaseGeneration: 1,
        target: postEvictTarget,
        overlayOnly: false,
        smoothing: true,
        enhanceParams: BASE_ENHANCE,
      });
      host.handleMessage({
        kind: "update-viewport",
        leaseGeneration: 1,
        envelope: {
          sourceIdentity: postEvictTarget.sourceIdentity,
          generation: postEvictTarget.generation,
          viewportRevision: 3,
          viewport: { ...BASE_VIEWPORT, panX: 64 },
          imageWidth: 2048,
          imageHeight: 2048,
        },
      });
      flush();

      expect(
        posted.some((m) => m.kind === "resident-invalidated" && m.sourceIdentity === "pyramid-img"),
      ).toBe(true);
      host.handleMessage({ kind: "retire", leaseGeneration: 1, reason: "test-done" });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("returns a late lease without transferring the canvas or starting a retired worker", async () => {
    const coordinator = createWorkbenchMediaBudget({ deviceMemory: 8 });
    const rig = createInProcessWorkerRig();
    const runtime = new WorkbenchGpuRuntime({ coordinator, gpu: rig.gpuHarness.gpu });
    const createWorker = vi.fn(() => rig.workerHandle);
    const client = new WorkbenchRenderWorkerClient({ runtime, createWorker });
    const { port1 } = createPairedFakeMessageChannel();
    const start = client.start({
      canvas: createFakeOffscreenCanvas(),
      domain: "2d-media",
      surfaceKind: "video",
      decodePort: port1.port,
    });
    const retirement = client.retire("unmounted");
    expect(await start).toMatchObject({ ok: false });
    expect(await retirement).toBe(true);
    expect(port1.closed).toBe(true);
    expect(createWorker).not.toHaveBeenCalled();
    expect(client.getState()).toBe("retired");
    expect(runtime.getHandoffTelemetry().activeDeviceCount).toBe(0);

    const next = new WorkbenchRenderWorkerClient({ runtime, createWorker });
    const result = await next.start({
      canvas: createFakeOffscreenCanvas(),
      domain: "2d-media",
      surfaceKind: "image",
    });
    expect(result.ok).toBe(true);
    await next.retire("done");
    runtime.dispose();
    coordinator.dispose();
  });

  it("blocks a second same-domain worker from spawning a concurrent device while Worker A is retiring", async () => {
    const coordinator = createWorkbenchMediaBudget({ deviceMemory: 8 });
    const rigA = createInProcessWorkerRig({ holdRetire: true });
    const rigB = createInProcessWorkerRig();
    const rigC = createInProcessWorkerRig();
    const runtime = new WorkbenchGpuRuntime({
      coordinator,
      gpu: rigA.gpuHarness.gpu,
      workbenchId: "wb-same-domain-worker",
    });

    const clientA = new WorkbenchRenderWorkerClient({
      runtime,
      createWorker: () => rigA.workerHandle,
      isolationScope: { crossOriginIsolated: false },
    });
    const startA = await clientA.start({
      canvas: createFakeOffscreenCanvas(),
      domain: "2d-media",
      surfaceKind: "image",
    });
    expect(startA.ok).toBe(true);
    const leaseA = clientA.getLease()!;

    const retireAPromise = clientA.retire("rapid-switch");
    expect(runtime.getStatus(true).fallbackReason).toBe("webgpu-domain-retirement-pending");

    const onStartFailedB = vi.fn();
    const clientB = new WorkbenchRenderWorkerClient({
      runtime,
      createWorker: () => rigB.workerHandle,
      isolationScope: { crossOriginIsolated: false },
      callbacks: { onStartFailed: onStartFailedB },
    });
    const startB = await clientB.start({
      canvas: createFakeOffscreenCanvas(),
      domain: "2d-media",
      surfaceKind: "image",
    });
    expect(startB).toEqual({ ok: false, reason: "external-lease-unavailable" });
    expect(onStartFailedB).toHaveBeenCalledWith("external-lease-unavailable");
    expect(rigB.gpuHarness.requestDeviceSpy).not.toHaveBeenCalled();
    expect(runtime.getHandoffTelemetry().peakActiveDevices).toBe(1);

    rigA.releaseHeldRetire();
    expect(await retireAPromise).toBe(true);
    expect(runtime.getHandoffTelemetry().activeDeviceCount).toBe(0);

    const clientC = new WorkbenchRenderWorkerClient({
      runtime,
      createWorker: () => rigC.workerHandle,
      isolationScope: { crossOriginIsolated: false },
    });
    const startC = await clientC.start({
      canvas: createFakeOffscreenCanvas(),
      domain: "2d-media",
      surfaceKind: "image",
    });
    expect(startC.ok).toBe(true);
    const leaseC = clientC.getLease()!;
    expect(leaseC.generation).toBeGreaterThan(leaseA.generation);
    expect(leaseC.leaseId).not.toBe(leaseA.leaseId);
    expect(runtime.getHandoffTelemetry().peakActiveDevices).toBe(1);

    await clientC.retire("done");
    runtime.dispose();
    coordinator.dispose();
  });

  it("redraws an already-presented resident image frame when enhancement or smoothing settings change without changing the presentation version", async () => {
    const coordinator = createWorkbenchMediaBudget({ deviceMemory: 8 });
    const workerRig = createInProcessWorkerRig();
    const runtime = new WorkbenchGpuRuntime({ coordinator, gpu: workerRig.gpuHarness.gpu });
    const controller = new FramePresentationController<string>({
      sourceIdentity: "image-enhance-redraw",
      frameIndex: 0,
      overlayRevision: 1,
      viewportRevision: 1,
    });
    const client = new WorkbenchRenderWorkerClient({
      runtime,
      presentationController: controller,
      createWorker: () => workerRig.workerHandle,
      isolationScope: { crossOriginIsolated: false },
    });

    expect(
      (
        await client.start({
          canvas: createFakeOffscreenCanvas(),
          domain: "2d-media",
          surfaceKind: "image",
        })
      ).ok,
    ).toBe(true);

    const target = controller.getTarget();
    client.setTarget({
      target,
      overlayOnly: false,
      smoothing: true,
      enhanceParams: BASE_ENHANCE,
    });
    client.updateViewport({
      sourceIdentity: target.sourceIdentity,
      generation: target.generation,
      viewportRevision: target.viewportRevision,
      viewport: BASE_VIEWPORT,
      imageWidth: 1280,
      imageHeight: 720,
    });
    client.flushPendingViewport();
    client.syncOverlay({
      target,
      vectors: createMinimalPackedVectors(1),
      masks: null,
      imageWidth: 1280,
      imageHeight: 720,
    });
    const fakeBitmap = { width: 1280, height: 720, close: vi.fn() };
    client.submitImageFrame({
      sourceIdentity: target.sourceIdentity,
      generation: target.generation,
      frameIndex: target.frameIndex,
      baseImage: fakeBitmap as unknown as ImageBitmap,
      imageWidth: 1280,
      imageHeight: 720,
      tiles: [],
      rasterFrame: null,
      residentToken: "img-enhance-1",
    });
    workerRig.flushRaf();
    expect(workerRig.renderedFrames).toHaveLength(1);

    client.setTarget({
      target,
      overlayOnly: false,
      smoothing: true,
      enhanceParams: { ...BASE_ENHANCE, brightness: 1.4, contrast: 1.2 },
    });
    workerRig.flushRaf();
    expect(workerRig.renderedFrames).toHaveLength(2);

    client.setTarget({
      target,
      overlayOnly: false,
      smoothing: false,
      enhanceParams: { ...BASE_ENHANCE, brightness: 1.4, contrast: 1.2 },
    });
    workerRig.flushRaf();
    expect(workerRig.renderedFrames).toHaveLength(3);

    await client.retire("done");
    runtime.dispose();
    coordinator.dispose();
  });
});
