import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkbenchGpuRuntime } from "../../engine-gpu/runtime";
import {
  GPU_BUFFER_USAGE,
  GPU_MAP_MODE,
  GPU_SHADER_STAGE,
  GPU_TEXTURE_USAGE,
} from "../../engine-gpu/schemas";
import { encodeCocoRle } from "./geometry/maskRle";
import { squareDilatePackedXorSeparable } from "./rasterMaskPackedMorphology";
import {
  createWorkbenchRuntimeMaskDeviceSource,
  RasterMaskWebGpuProvider,
} from "./rasterMaskWebGpu";
import { RasterMaskWorkerPool } from "./rasterMaskWorkerPool";
import type { RasterMaskWorkerRequest, RasterMaskWorkerResponse } from "./rasterMaskWorkerProtocol";
import {
  buildRasterMaskMorphologyPatchesFromXorWords,
  buildRasterMaskWorkerSession,
  decodeRasterMaskSessionTile,
  preparePackedRasterMaskMorphologyRoi,
  type RasterMaskWorkerSession,
} from "./rasterMaskWorkerRuntime";
import { SparseMaskTileStore } from "./sparseMaskTileStore";
import { createWorkbenchMediaBudget } from "./workbenchMediaBudget";

function installGpuBitflags() {
  const g = globalThis as Record<string, unknown>;
  if (!g.GPUBufferUsage) g.GPUBufferUsage = GPU_BUFFER_USAGE;
  if (!g.GPUTextureUsage) g.GPUTextureUsage = GPU_TEXTURE_USAGE;
  if (!g.GPUShaderStage) g.GPUShaderStage = GPU_SHADER_STAGE;
  if (!g.GPUMapMode) g.GPUMapMode = GPU_MAP_MODE;
}

function createComputeBackedSharedDevice() {
  installGpuBitflags();
  let resolveLost!: (info: GPUDeviceLostInfo) => void;
  const destroyDeviceMock = vi.fn();
  const createdBuffers: Array<{
    label?: string;
    size: number;
    data: Uint8Array;
    destroy: ReturnType<typeof vi.fn>;
  }> = [];

  let lastSourceWords: Uint32Array | null = null;
  let lastParams: Uint32Array | null = null;
  let lastReadbackBuffer: { data: Uint8Array } | null = null;

  const device = {
    features: new Set(["core-features-and-limits", "timestamp-query"]),
    limits: {
      maxBufferSize: 512 * 1024 * 1024,
      maxStorageBufferBindingSize: 256 * 1024 * 1024,
      maxComputeWorkgroupsPerDimension: 65_535,
    },
    lost: new Promise<GPUDeviceLostInfo>((resolve) => {
      resolveLost = resolve;
    }),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    destroy: destroyDeviceMock,
    createShaderModule: vi.fn(() => ({
      getCompilationInfo: vi.fn(async () => ({ messages: [] })),
    })),
    createComputePipelineAsync: vi.fn(async () => ({
      getBindGroupLayout: vi.fn(() => ({})),
    })),
    createBuffer: vi.fn((desc: GPUBufferDescriptor) => {
      const storage = {
        label: desc.label,
        size: desc.size,
        data: new Uint8Array(desc.size),
        destroy: vi.fn(),
      };
      createdBuffers.push(storage);
      return {
        size: desc.size,
        destroy: storage.destroy,
        mapAsync: vi.fn(async () => undefined),
        getMappedRange: vi.fn((offset = 0, size = desc.size) =>
          storage.data.buffer.slice(offset, offset + size),
        ),
        unmap: vi.fn(),
        __storage: storage,
      };
    }),
    createBindGroup: vi.fn(() => ({})),
    createCommandEncoder: vi.fn(() => ({
      beginComputePass: vi.fn(() => ({
        setPipeline: vi.fn(),
        setBindGroup: vi.fn(),
        dispatchWorkgroups: vi.fn(),
        end: vi.fn(),
      })),
      copyBufferToBuffer: vi.fn(
        (
          _src: unknown,
          _srcOffset: number,
          dst: { __storage: { data: Uint8Array } },
          dstOffset: number,
          size: number,
        ) => {
          lastReadbackBuffer = dst.__storage;
          if (lastSourceWords && lastParams) {
            const cpuRef = squareDilatePackedXorSeparable({
              sourceWords: lastSourceWords,
              sourceWordsPerRow: lastParams[2],
              inputWidth: lastParams[0],
              inputHeight: lastParams[1],
              coreOffsetX: lastParams[3],
              coreOffsetY: lastParams[4],
              coreWidth: lastParams[5],
              coreHeight: lastParams[6],
              radius: lastParams[8],
            });
            const bytes = new Uint8Array(
              cpuRef.xorWords.buffer,
              cpuRef.xorWords.byteOffset,
              Math.min(size, cpuRef.xorWords.byteLength),
            );
            lastReadbackBuffer.data.set(bytes, dstOffset);
          }
        },
      ),
      finish: vi.fn(() => ({})),
    })),
    queue: {
      writeBuffer: vi.fn(
        (
          buffer: { __storage?: { label?: string; data: Uint8Array } },
          offset: number,
          data: ArrayBufferView,
        ) => {
          const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
          buffer.__storage?.data.set(bytes, offset);
          if (buffer.__storage?.label?.includes("packed source")) {
            lastSourceWords = new Uint32Array(
              data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength),
            );
          } else if (buffer.__storage?.label?.includes("params")) {
            lastParams = new Uint32Array(
              data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength),
            );
          }
        },
      ),
      submit: vi.fn(),
      onSubmittedWorkDone: vi.fn(async () => undefined),
    },
  } as unknown as GPUDevice;

  const adapter = {
    info: {
      vendor: "nvidia",
      architecture: "ampere",
      device: "rtx-3090",
      description: "NVIDIA RTX 3090",
      isFallbackAdapter: false,
    },
    features: new Set(["core-features-and-limits", "timestamp-query"]),
    requestDevice: vi.fn(async () => device),
  } as unknown as GPUAdapter;

  return {
    device,
    adapter,
    createdBuffers,
    destroyDeviceMock,
    triggerLost: (reason = "unknown", message = "gpu-lost") => {
      resolveLost({ reason, message } as GPUDeviceLostInfo);
    },
  };
}

class SharedDispatchTestWorker {
  onmessage: ((event: MessageEvent<RasterMaskWorkerResponse>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  private readonly sessions = new Map<string, RasterMaskWorkerSession>();
  private readonly pending = new Map<
    number,
    (msg: Extract<RasterMaskWorkerRequest, { kind: "morphology_gpu_result" }>) => void
  >();
  private nextDispatchId = 0;
  readonly receivedKinds: string[] = [];

  postMessage(request: RasterMaskWorkerRequest): void {
    this.receivedKinds.push(request.kind);
    if (request.kind === "register_session") {
      this.sessions.set(
        request.sessionId,
        buildRasterMaskWorkerSession(request.sha256, request.rle),
      );
      return;
    }
    if (request.kind === "release_session") {
      this.sessions.delete(request.sessionId);
      return;
    }
    if (request.kind === "morphology_gpu_result") {
      const resolve = this.pending.get(request.dispatchId);
      if (resolve) {
        this.pending.delete(request.dispatchId);
        resolve(request);
      }
      return;
    }
    if (request.kind === "tile_decode") {
      const session = this.sessions.get(request.sessionId)!;
      const alpha = decodeRasterMaskSessionTile(session, request.rect);
      queueMicrotask(() => {
        this.onmessage?.({
          data: {
            kind: "tile_decode",
            id: request.id,
            ok: true,
            sessionId: request.sessionId,
            sha256: request.sha256,
            rect: request.rect,
            alpha,
          },
        } as MessageEvent<RasterMaskWorkerResponse>);
      });
      return;
    }
    if (request.kind === "morphology_roi") {
      void this.handleMorphology(request).catch((error) => {
        this.onmessage?.({
          data: {
            kind: "morphology_roi",
            id: request.id,
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          },
        } as MessageEvent<RasterMaskWorkerResponse>);
      });
    }
  }

  terminate(): void {}

  private async handleMorphology(
    request: Extract<RasterMaskWorkerRequest, { kind: "morphology_roi" }>,
  ): Promise<void> {
    const session = this.sessions.get(request.sessionId)!;
    const packed = preparePackedRasterMaskMorphologyRoi(session, request);
    const dispatchId = ++this.nextDispatchId;
    const reply = await new Promise<
      Extract<RasterMaskWorkerRequest, { kind: "morphology_gpu_result" }>
    >((resolve) => {
      this.pending.set(dispatchId, resolve);
      this.onmessage?.({
        data: {
          kind: "morphology_gpu_dispatch",
          id: request.id,
          dispatchId,
          inputWidth: request.input.width,
          inputHeight: request.input.height,
          coreOffsetX: request.core.x - request.input.x,
          coreOffsetY: request.core.y - request.input.y,
          coreWidth: request.core.width,
          coreHeight: request.core.height,
          radius: request.operation.radius,
          budgetBytes: request.gpuBufferBudgetBytes,
          sourceWords: new Uint32Array(packed.sourceWords),
          sourceWordsPerRow: packed.wordsPerRow,
        },
      } as MessageEvent<RasterMaskWorkerResponse>);
    });

    let backend: "webgpu" | "cpu" | "cpu-fallback";
    let fallbackReason: Extract<
      RasterMaskWorkerResponse,
      { kind: "morphology_roi"; ok: true }
    >["fallbackReason"] = null;
    let xorWords: Uint32Array;
    let xorWordsPerRow: number;

    if (reply.result.ok) {
      backend = "webgpu";
      xorWords = reply.result.xorWords;
      xorWordsPerRow = reply.result.xorWordsPerRow;
    } else {
      backend = reply.result.attemptedGpu ? "cpu-fallback" : "cpu";
      fallbackReason = reply.result.reason;
      const cpu = squareDilatePackedXorSeparable({
        sourceWords: packed.sourceWords,
        sourceWordsPerRow: packed.wordsPerRow,
        inputWidth: request.input.width,
        inputHeight: request.input.height,
        coreOffsetX: request.core.x - request.input.x,
        coreOffsetY: request.core.y - request.input.y,
        coreWidth: request.core.width,
        coreHeight: request.core.height,
        radius: request.operation.radius,
      });
      xorWords = cpu.xorWords;
      xorWordsPerRow = cpu.xorWordsPerRow;
    }

    const diff = buildRasterMaskMorphologyPatchesFromXorWords(
      session,
      request,
      xorWords,
      xorWordsPerRow,
    );
    this.onmessage?.({
      data: {
        kind: "morphology_roi",
        id: request.id,
        ok: true,
        sessionId: request.sessionId,
        sha256: request.sha256,
        sourceRevision: request.sourceRevision,
        backend,
        fallbackReason,
        changedPixels: diff.changedPixels,
        changedBounds: diff.changedBounds,
        patches: diff.patches,
        metrics: {
          totalMs: 2,
          cpuStrategy: backend === "webgpu" ? "not-run" : "packed-separable",
          failureStage: reply.result.ok ? null : reply.result.failureStage,
          inputPixels: request.input.width * request.input.height,
          corePixels: request.core.width * request.core.height,
          backendPrepareMs: 0.5,
          prepareStrategy: packed.prepareStrategy,
          directRleScanMs: 0,
          baseCacheFillMs: 0,
          packedAssembleMs: 0,
          dirtyOverlayMs: 0,
          baseCacheHitTiles: 0,
          baseCacheMissTiles: 0,
          baseCacheEvictedTiles: 0,
          baseCacheRetainedBytes: 0,
          sourceScratchCapacityBytes: 0,
          computeMs: 0.8,
          diffOrPatchMs: diff.diffMs,
          xorOutputStrategy: "dense-word-scatter",
          xorTotalWords: diff.xorTotalWords ?? 0,
          xorNonZeroWords: diff.xorNonZeroWords ?? 0,
          xorWordDensity: diff.xorWordDensity ?? 0,
          xorChangedPixels: diff.changedPixels,
          xorTouchedTiles: diff.xorTouchedTiles ?? diff.patches.length,
          xorScanMs: 0,
          xorPatchAllocateMs: 0,
          xorPatchScatterMs: 0,
          wordPatchBuildMs: 0,
          gpuUploadSubmitMs: reply.result.ok ? reply.result.metrics.uploadSubmitMs : null,
          gpuReadbackMs: reply.result.ok ? reply.result.metrics.readbackMs : null,
          gpuPassMs: null,
          fallbackMaterializeMs: null,
          cpuBudgetBytes: request.cpuComputeBudgetBytes,
          gpuBudgetBytes: request.gpuBufferBudgetBytes,
          cpuTransientBytes: 1024,
          denseTransientBytes: 0,
          packedIntermediateBytes: 0,
          patchUpperBoundBytes: 1024,
          inputAlphaBytes: 0,
          packedSourceBytes: packed.sourceWords.byteLength,
          xorReadbackBytes: xorWords.byteLength,
          allocatedGpuBytes: reply.snapshot.allocatedBytes,
          gpuSourceCapacityBytes: reply.snapshot.sourceCapacityBytes,
          gpuXorCapacityBytes: reply.snapshot.xorCapacityBytes,
          gpuReadbackCapacityBytes: reply.snapshot.readbackCapacityBytes,
          webGpuCircuitState: reply.snapshot.circuitState,
          webGpuCooldownRemainingMs: reply.snapshot.cooldownRemainingMs,
          webGpuConsecutiveFailures: reply.snapshot.consecutiveFailures,
          webGpuDeviceLost: reply.snapshot.deviceLost,
        },
      },
    } as MessageEvent<RasterMaskWorkerResponse>);
  }
}

describe("rasterMaskWebGpu shared-device convergence", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("shares WorkbenchGpuRuntime GPUDevice without calling standalone requestDevice and preserves undo/redo patch fidelity", async () => {
    const gpuEnv = createComputeBackedSharedDevice();
    const coordinator = createWorkbenchMediaBudget({ deviceMemory: 8 });
    const runtime = new WorkbenchGpuRuntime({
      coordinator,
      gpu: {
        requestAdapter: vi.fn(async () => gpuEnv.adapter),
        getPreferredCanvasFormat: () => "rgba8unorm",
      },
    });

    const session = await runtime.acquireSession({ domain: "2d-media" });
    expect(session?.device).toBe(gpuEnv.device);
    expect(gpuEnv.adapter.requestDevice).toHaveBeenCalledTimes(1);

    const provider = new RasterMaskWebGpuProvider(
      createWorkbenchRuntimeMaskDeviceSource(runtime, "2d-media"),
    );
    provider.warmup();
    expect(await provider.whenSettled()).toBe("ready");
    expect(gpuEnv.adapter.requestDevice).toHaveBeenCalledTimes(1);

    const width = 2048;
    const height = 2048;
    const baseAlpha = new Uint8Array(width * height);
    baseAlpha[100 * width + 100] = 255;
    const baseRle = encodeCocoRle(baseAlpha, width, height);

    const pool = new RasterMaskWorkerPool({
      size: 1,
      webGpuProvider: provider,
      createWorker: () => new SharedDispatchTestWorker() as unknown as Worker,
    });

    const store = new SparseMaskTileStore({
      sessionId: "mask-gpu-1",
      sha256: "sha-gpu-1",
      baseRle,
      backend: pool,
      deviceMemory: 8,
      morphologyBackendPolicy: "webgpu-candidate",
      cpuComputeBudgetBytes: 64 * 1024 * 1024,
      gpuBufferBudgetBytes: 64 * 1024 * 1024,
    });

    const command = await store.morphologyRoi(
      { x: 0, y: 0, width, height },
      { operation: "dilate", kernelShape: "square", radius: 2 },
      { name: "dilate-r2", sourceRevision: 1 },
    );
    expect(command).not.toBeNull();
    expect(command?.changedPixels).toBe(24);
    expect(pool.getComputeResources().lastBackend).toBe("webgpu");
    expect(gpuEnv.adapter.requestDevice).toHaveBeenCalledTimes(1);

    expect(store.containsPixel(98, 98)).toBe(true);
    expect(store.containsPixel(102, 102)).toBe(true);

    store.applyHistoryCommand(command!);
    expect(store.containsPixel(98, 98)).toBe(false);
    expect(store.containsPixel(100, 100)).toBe(true);
    expect(store.snapshot().dirtyTiles).toBe(0);

    store.applyHistoryCommand(command!);
    expect(store.containsPixel(98, 98)).toBe(true);
    expect(store.containsPixel(102, 102)).toBe(true);

    provider.dispose();
    expect(gpuEnv.destroyDeviceMock).not.toHaveBeenCalled();
    expect(gpuEnv.createdBuffers.every((buf) => buf.destroy.mock.calls.length === 1)).toBe(true);

    store.dispose();
    pool.dispose();
    runtime.dispose();
    expect(gpuEnv.destroyDeviceMock).toHaveBeenCalledTimes(1);
    coordinator.dispose();
  });

  it("falls back to CPU when WorkbenchGpuRuntime is unavailable or in cooldown, and releases buffers on domain switch without destroying device", async () => {
    let clockMs = 5_000;
    const gpuEnv = createComputeBackedSharedDevice();
    const coordinator = createWorkbenchMediaBudget({ deviceMemory: 8 });
    const runtime = new WorkbenchGpuRuntime({
      coordinator,
      now: () => clockMs,
      cooldownMs: 30_000,
      gpu: {
        requestAdapter: vi.fn(async () => gpuEnv.adapter),
        getPreferredCanvasFormat: () => "rgba8unorm",
      },
    });

    const provider = new RasterMaskWebGpuProvider(
      createWorkbenchRuntimeMaskDeviceSource(runtime, "2d-media"),
      { now: () => clockMs, cooldownMs: 30_000 },
    );
    provider.warmup();
    expect(await provider.whenSettled()).toBe("ready");

    const sourceWords = new Uint32Array(2 * 4);
    sourceWords[0] = 1;
    const okRun = await provider.runSquareDilateXor({
      inputWidth: 64,
      inputHeight: 4,
      coreOffsetX: 0,
      coreOffsetY: 0,
      coreWidth: 64,
      coreHeight: 4,
      radius: 1,
      budgetBytes: 1024 * 1024,
      sourceWords,
      sourceWordsPerRow: 2,
    });
    expect(okRun.ok).toBe(true);
    expect(provider.snapshot().allocatedBytes).toBeGreaterThan(0);

    runtime.simulateDeviceLossForTesting("mask-runtime-loss");
    expect(provider.snapshot().allocatedBytes).toBe(0);
    expect(provider.snapshot().circuitState).toBe("cooldown");

    const cooldownRun = await provider.runSquareDilateXor({
      inputWidth: 64,
      inputHeight: 4,
      coreOffsetX: 0,
      coreOffsetY: 0,
      coreWidth: 64,
      coreHeight: 4,
      radius: 1,
      budgetBytes: 1024 * 1024,
      sourceWords,
      sourceWordsPerRow: 2,
    });
    expect(cooldownRun.ok).toBe(false);
    if (!cooldownRun.ok) {
      expect(cooldownRun.reason).toBe("device-lost");
    }

    clockMs += 31_000;
    provider.warmup();
    expect(await provider.whenSettled()).toBe("ready");

    const noGpuRuntime = new WorkbenchGpuRuntime({ coordinator, gpu: null });
    const noGpuProvider = new RasterMaskWebGpuProvider(
      createWorkbenchRuntimeMaskDeviceSource(noGpuRuntime, "2d-media"),
    );
    noGpuProvider.warmup();
    await noGpuProvider.whenSettled();
    expect(noGpuProvider.snapshot().state).toBe("unavailable");
    expect(noGpuProvider.snapshot().lastFailure).toBe("navigator-gpu-unavailable");

    noGpuProvider.dispose();
    noGpuRuntime.dispose();
    provider.dispose();
    runtime.dispose();
    coordinator.dispose();
  });

  it("declines main-thread GPU warmup without retiring an active external render worker lease", async () => {
    const gpuEnv = createComputeBackedSharedDevice();
    const coordinator = createWorkbenchMediaBudget({ deviceMemory: 8 });
    const runtime = new WorkbenchGpuRuntime({
      coordinator,
      gpu: {
        requestAdapter: vi.fn(async () => gpuEnv.adapter),
        getPreferredCanvasFormat: () => "rgba8unorm",
      },
    });

    const onRetireRequested = vi.fn();
    runtime.registerDomainRetirementHandler("2d-media", onRetireRequested);
    const lease = await runtime.acquireExternalDomainLease("2d-media");
    expect(lease).not.toBeNull();
    expect(runtime.isDomainExternallyOwned("2d-media")).toBe(true);

    const provider = new RasterMaskWebGpuProvider(
      createWorkbenchRuntimeMaskDeviceSource(runtime, "2d-media"),
    );
    provider.warmup();
    await provider.whenSettled();

    expect(onRetireRequested).not.toHaveBeenCalled();
    expect(runtime.isDomainExternallyOwned("2d-media")).toBe(true);
    expect(runtime.getHandoffTelemetry().activeDeviceCount).toBe(1);
    expect(gpuEnv.adapter.requestDevice).not.toHaveBeenCalled();

    runtime.confirmExternalDomainRetirement(lease!.generation, lease!.leaseId);
    provider.dispose();
    runtime.dispose();
    coordinator.dispose();
  });
});
