import tgpu, { type TgpuRoot } from "typegpu";
import {
  getWorkbenchMediaBudget,
  registerExternalMediaCache,
  type ExternalMediaCacheHandle,
} from "../stage/shared/workbenchMediaBudget";
import type { RasterResourceCoordinator } from "../stage/shared/rasterResourceCoordinator";
import { readUnifiedWebGpuExperiment } from "./unifiedGpuExperiment";
import type {
  WorkbenchGpuAdapterInfo,
  WorkbenchGpuBackendKind,
  WorkbenchGpuStatus,
} from "./schemas";

const DEFAULT_COOLDOWN_MS = 30_000;
const GPU_DIAGNOSTICS_ENABLED =
  typeof import.meta !== "undefined" &&
  Boolean(import.meta.env?.DEV || import.meta.env?.MODE === "e2e");

export type WorkbenchGpuLifecycleState =
  | { readonly kind: "idle"; readonly generation: number }
  | {
      readonly kind: "initializing";
      readonly generation: number;
      readonly promise: Promise<WorkbenchGpuReadySession | null>;
    }
  | {
      readonly kind: "ready";
      readonly generation: number;
      readonly session: WorkbenchGpuReadySession;
    }
  | {
      readonly kind: "cooldown";
      readonly generation: number;
      readonly reason: string;
      readonly retryAtMs: number;
    }
  | {
      readonly kind: "unavailable";
      readonly generation: number;
      readonly reason: string;
    };

export interface WorkbenchGpuReadySession {
  readonly generation: number;
  readonly root: TgpuRoot;
  readonly device: GPUDevice;
  readonly adapterInfo: WorkbenchGpuAdapterInfo;
  readonly hasTimestampQuery: boolean;
  readonly preferredFormat: GPUTextureFormat;
}

export type WorkbenchGpuNavigatorLike = Pick<GPU, "requestAdapter"> &
  Partial<Pick<GPU, "getPreferredCanvasFormat">>;

export interface WorkbenchGpuRuntimeOptions {
  readonly coordinator?: RasterResourceCoordinator;
  readonly now?: () => number;
  readonly cooldownMs?: number;
  readonly gpu?: WorkbenchGpuNavigatorLike | null;
}

export interface WorkbenchGpuDiagnosticsApi {
  getStatus(): WorkbenchGpuStatus;
  simulateDeviceLossForTesting(reason?: string): void;
  resetForTesting(): void;
}

declare global {
  interface Window {
    __workbenchGpuDiagnostics?: WorkbenchGpuDiagnosticsApi;
  }
}

function extractAdapterInfo(adapter: GPUAdapter): WorkbenchGpuAdapterInfo {
  const info = (
    adapter as GPUAdapter & {
      info?: {
        vendor?: string;
        architecture?: string;
        device?: string;
        description?: string;
        isFallbackAdapter?: boolean;
      };
      isFallbackAdapter?: boolean;
    }
  ).info;
  const fallbackFlag =
    typeof info?.isFallbackAdapter === "boolean"
      ? info.isFallbackAdapter
      : typeof (adapter as GPUAdapter & { isFallbackAdapter?: boolean }).isFallbackAdapter ===
          "boolean"
        ? Boolean((adapter as GPUAdapter & { isFallbackAdapter?: boolean }).isFallbackAdapter)
        : null;
  return {
    vendor: info?.vendor ? String(info.vendor) : null,
    architecture: info?.architecture ? String(info.architecture) : null,
    device: info?.device ? String(info.device) : null,
    description: info?.description ? String(info.description) : null,
    isFallbackAdapter: fallbackFlag,
  };
}

export class WorkbenchGpuRuntime {
  private state: WorkbenchGpuLifecycleState = { kind: "idle", generation: 0 };
  private readonly now: () => number;
  private readonly cooldownMs: number;
  private readonly coordinator: RasterResourceCoordinator;
  private readonly explicitGpu: WorkbenchGpuNavigatorLike | null | undefined;
  private readonly listeners = new Set<() => void>();
  private readonly tileAtlases = new Set<{
    readonly evict: (targetBytes: number) => number;
    bytes: number;
  }>();

  private bufferBudgetHandle: ExternalMediaCacheHandle | null = null;
  private atlasBudgetHandle: ExternalMediaCacheHandle | null = null;
  private bufferBytes = 0;
  private vectorMaskBytes = 0;
  private pointCloudBytes = 0;
  private activeBackend: WorkbenchGpuBackendKind = "legacy-canvas2d";
  private renderedFrames = 0;
  private lastGpuPassMs: number | null = null;
  private lastMainSubmitMs: number | null = null;
  private ingestedVideoFrames = 0;
  private closedVideoFrames = 0;
  private externalImportFailures = 0;
  private gpuVectorShapeCount = 0;
  private gpuMaskTileCount = 0;
  private lastPickLatencyMs: number | null = null;
  private octreeActiveNodeCount = 0;
  private octreeActivePointCount = 0;
  private lastCuboidFitMs: number | null = null;

  constructor(options?: WorkbenchGpuRuntimeOptions) {
    this.now = options?.now ?? (() => performance.now());
    this.cooldownMs = options?.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    this.coordinator = options?.coordinator ?? getWorkbenchMediaBudget();
    this.explicitGpu = options?.gpu;
  }

  private getGpuNavigator(): WorkbenchGpuNavigatorLike | null {
    if (this.explicitGpu !== undefined) return this.explicitGpu;
    if (typeof navigator === "undefined" || !("gpu" in navigator)) return null;
    return navigator.gpu ?? null;
  }

  private ensureBudgetHandles(): void {
    if (!this.bufferBudgetHandle) {
      this.bufferBudgetHandle = registerExternalMediaCache(this.coordinator, {
        owner: "workbench-gpu-core:buffers",
        category: "gpu-buffer",
        priority: 2,
        evictableBytes: () => this.bufferBytes + this.vectorMaskBytes + this.pointCloudBytes,
        evict: () => 0,
      });
    }
    if (!this.atlasBudgetHandle) {
      this.atlasBudgetHandle = registerExternalMediaCache(this.coordinator, {
        owner: "workbench-gpu-core:tile-atlas",
        category: "background-detail",
        priority: 3,
        evictableBytes: () => this.allocatedAtlasBytes,
        evict: (targetBytes) => {
          let freed = 0;
          for (const atlas of this.tileAtlases) {
            freed += atlas.evict(Math.max(0, targetBytes - freed));
            if (freed >= targetBytes) break;
          }
          return freed;
        },
      });
    }
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  registerTileAtlas(evict: (targetBytes: number) => number): ExternalMediaCacheHandle {
    this.ensureBudgetHandles();
    const atlas = { evict, bytes: 0 };
    this.tileAtlases.add(atlas);
    return {
      syncBytes: (bytes) => {
        if (!this.tileAtlases.has(atlas) || atlas.bytes === bytes) return;
        atlas.bytes = bytes;
        this.atlasBudgetHandle?.syncBytes(this.allocatedAtlasBytes);
      },
      dispose: () => {
        if (this.tileAtlases.delete(atlas) && atlas.bytes > 0) {
          this.atlasBudgetHandle?.syncBytes(this.allocatedAtlasBytes);
        }
      },
    };
  }

  private get allocatedAtlasBytes(): number {
    let bytes = 0;
    for (const atlas of this.tileAtlases) bytes += atlas.bytes;
    return bytes;
  }

  private clearAtlasBudget(): void {
    this.tileAtlases.clear();
    this.atlasBudgetHandle?.syncBytes(0);
  }

  private emit(): void {
    this.listeners.forEach((fn) => fn());
  }

  syncBufferVramBytes(bytes: number): void {
    this.ensureBudgetHandles();
    this.bufferBytes = Math.max(0, Math.floor(bytes));
    this.bufferBudgetHandle?.syncBytes(
      this.bufferBytes + this.vectorMaskBytes + this.pointCloudBytes,
    );
  }

  syncVectorMaskVramBytes(bytes: number, vectorShapeCount = 0, maskTileCount = 0): void {
    this.ensureBudgetHandles();
    this.vectorMaskBytes = Math.max(0, Math.floor(bytes));
    this.gpuVectorShapeCount = Math.max(0, Math.floor(vectorShapeCount));
    this.gpuMaskTileCount = Math.max(0, Math.floor(maskTileCount));
    this.bufferBudgetHandle?.syncBytes(
      this.bufferBytes + this.vectorMaskBytes + this.pointCloudBytes,
    );
  }

  syncPointCloudVramBytes(bytes: number, activeNodes = 0, activePoints = 0): void {
    this.ensureBudgetHandles();
    this.pointCloudBytes = Math.max(0, Math.floor(bytes));
    this.octreeActiveNodeCount = Math.max(0, Math.floor(activeNodes));
    this.octreeActivePointCount = Math.max(0, Math.floor(activePoints));
    this.bufferBudgetHandle?.syncBytes(
      this.bufferBytes + this.vectorMaskBytes + this.pointCloudBytes,
    );
  }

  recordCuboidFitTelemetry(latencyMs: number): void {
    this.lastCuboidFitMs = latencyMs;
  }

  recordPickTelemetry(latencyMs: number): void {
    this.lastPickLatencyMs = latencyMs;
  }

  recordFrameTelemetry(metrics: {
    backend: WorkbenchGpuBackendKind;
    mainSubmitMs: number;
    gpuPassMs?: number | null;
  }): void {
    const prevBackend = this.activeBackend;
    this.activeBackend = metrics.backend;
    this.renderedFrames += 1;
    this.lastMainSubmitMs = metrics.mainSubmitMs;
    if (metrics.gpuPassMs !== undefined) {
      this.lastGpuPassMs = metrics.gpuPassMs;
    }
    if (prevBackend !== metrics.backend) {
      this.emit();
    }
  }

  recordVideoExternalTelemetry(delta: {
    ingested?: number;
    closed?: number;
    failures?: number;
  }): void {
    if (delta.ingested) this.ingestedVideoFrames += delta.ingested;
    if (delta.closed) this.closedVideoFrames += delta.closed;
    if (delta.failures) this.externalImportFailures += delta.failures;
  }

  setFallbackBackend(backend: WorkbenchGpuBackendKind): void {
    if (this.activeBackend !== backend) {
      this.activeBackend = backend;
      this.emit();
    }
  }

  getStatus(requested = readUnifiedWebGpuExperiment()): WorkbenchGpuStatus {
    const allocatedVramBytes =
      this.bufferBytes + this.vectorMaskBytes + this.pointCloudBytes + this.allocatedAtlasBytes;
    if (this.state.kind === "ready") {
      const { adapterInfo, hasTimestampQuery } = this.state.session;
      return {
        requested,
        active: requested && this.activeBackend === "webgpu",
        backend: requested ? this.activeBackend : "legacy-canvas2d",
        adapterVendor: adapterInfo.vendor,
        adapterArchitecture: adapterInfo.architecture,
        isFallbackAdapter: adapterInfo.isFallbackAdapter,
        hasTimestampQuery,
        allocatedVramBytes,
        fallbackReason: null,
        renderedFrames: this.renderedFrames,
        lastGpuPassMs: this.lastGpuPassMs,
        lastMainSubmitMs: this.lastMainSubmitMs,
        ingestedVideoFrames: this.ingestedVideoFrames,
        closedVideoFrames: this.closedVideoFrames,
        externalImportFailures: this.externalImportFailures,
        gpuVectorShapeCount: this.gpuVectorShapeCount,
        gpuMaskTileCount: this.gpuMaskTileCount,
        lastPickLatencyMs: this.lastPickLatencyMs,
        pointCloudVramBytes: this.pointCloudBytes,
        octreeActiveNodeCount: this.octreeActiveNodeCount,
        octreeActivePointCount: this.octreeActivePointCount,
        lastCuboidFitMs: this.lastCuboidFitMs,
      };
    }
    const fallbackReason =
      this.state.kind === "cooldown" || this.state.kind === "unavailable"
        ? this.state.reason
        : null;
    return {
      requested,
      active: false,
      backend: requested ? this.activeBackend : "legacy-canvas2d",
      adapterVendor: null,
      adapterArchitecture: null,
      isFallbackAdapter: null,
      hasTimestampQuery: false,
      allocatedVramBytes,
      fallbackReason,
      renderedFrames: this.renderedFrames,
      lastGpuPassMs: this.lastGpuPassMs,
      lastMainSubmitMs: this.lastMainSubmitMs,
      ingestedVideoFrames: this.ingestedVideoFrames,
      closedVideoFrames: this.closedVideoFrames,
      externalImportFailures: this.externalImportFailures,
      gpuVectorShapeCount: this.gpuVectorShapeCount,
      gpuMaskTileCount: this.gpuMaskTileCount,
      lastPickLatencyMs: this.lastPickLatencyMs,
      pointCloudVramBytes: this.pointCloudBytes,
      octreeActiveNodeCount: this.octreeActiveNodeCount,
      octreeActivePointCount: this.octreeActivePointCount,
      lastCuboidFitMs: this.lastCuboidFitMs,
    };
  }

  async acquireSession(): Promise<WorkbenchGpuReadySession | null> {
    if (this.state.kind === "ready") {
      return this.state.session;
    }
    if (this.state.kind === "initializing") {
      return this.state.promise;
    }
    if (this.state.kind === "unavailable") {
      return null;
    }
    if (this.state.kind === "cooldown" && this.now() < this.state.retryAtMs) {
      return null;
    }

    const gpu = this.getGpuNavigator();
    if (!gpu || typeof gpu.requestAdapter !== "function") {
      this.state = {
        kind: "unavailable",
        generation: this.state.generation + 1,
        reason: "webgpu-navigator-unavailable",
      };
      this.emit();
      return null;
    }

    const generation = this.state.generation + 1;
    const promise = this.initDevice(gpu, generation);
    this.state = { kind: "initializing", generation, promise };
    this.emit();
    return promise;
  }

  private async initDevice(
    gpu: WorkbenchGpuNavigatorLike,
    generation: number,
  ): Promise<WorkbenchGpuReadySession | null> {
    try {
      const adapter = await gpu.requestAdapter({ powerPreference: "high-performance" });
      if (!adapter) {
        if (this.state.generation === generation) {
          this.state = {
            kind: "unavailable",
            generation,
            reason: "webgpu-adapter-unavailable",
          };
          this.emit();
        }
        return null;
      }

      const hasTimestampQuery = adapter.features.has("timestamp-query");
      const device = await adapter.requestDevice({
        requiredFeatures: hasTimestampQuery ? ["timestamp-query"] : [],
      });

      if (this.state.generation !== generation) {
        device.destroy();
        return null;
      }

      const root = tgpu.initFromDevice({ device });
      const preferredFormat =
        typeof gpu.getPreferredCanvasFormat === "function"
          ? gpu.getPreferredCanvasFormat()
          : "rgba8unorm";

      const session: WorkbenchGpuReadySession = {
        generation,
        root,
        device,
        adapterInfo: extractAdapterInfo(adapter),
        hasTimestampQuery,
        preferredFormat,
      };

      void device.lost.then((info) => {
        if (this.state.kind === "ready" && this.state.generation === generation) {
          const reason = [info.reason, info.message].filter(Boolean).join(": ") || "device-lost";
          this.tripCircuitBreaker(generation, `webgpu-device-lost: ${reason}`, false);
        }
      });

      if (typeof device.addEventListener === "function") {
        device.addEventListener("uncapturederror", (event) => {
          if (this.state.kind === "ready" && this.state.generation === generation) {
            const gpuErr = (event as GPUUncapturedErrorEvent).error;
            const msg = gpuErr?.message || "uncaptured-gpu-error";
            this.tripCircuitBreaker(generation, `webgpu-uncaptured-error: ${msg}`, true);
          }
        });
      }

      this.ensureBudgetHandles();
      this.state = { kind: "ready", generation, session };
      this.activeBackend = "webgpu";
      this.emit();
      return session;
    } catch (error) {
      if (this.state.generation === generation) {
        const msg = error instanceof Error ? error.message : String(error);
        this.state = {
          kind: "cooldown",
          generation,
          reason: `webgpu-init-failed: ${msg}`,
          retryAtMs: this.now() + this.cooldownMs,
        };
        this.emit();
      }
      return null;
    }
  }

  private tripCircuitBreaker(generation: number, reason: string, destroyDevice: boolean): void {
    const prev = this.state;
    const nextGen = generation + 1;
    this.state = {
      kind: "cooldown",
      generation: nextGen,
      reason,
      retryAtMs: this.now() + this.cooldownMs,
    };
    this.syncBufferVramBytes(0);
    this.syncVectorMaskVramBytes(0, 0, 0);
    this.syncPointCloudVramBytes(0, 0, 0);
    this.clearAtlasBudget();
    if (this.activeBackend === "webgpu") {
      this.activeBackend = "legacy-canvas2d";
    }
    if (destroyDevice && prev.kind === "ready") {
      try {
        prev.session.root.destroy();
      } catch {
        prev.session.device.destroy();
      }
    }
    this.emit();
  }

  simulateDeviceLossForTesting(reason = "simulated-device-loss"): void {
    if (this.state.kind === "ready") {
      this.tripCircuitBreaker(this.state.generation, `webgpu-device-lost: ${reason}`, true);
    } else {
      this.state = {
        kind: "cooldown",
        generation: this.state.generation + 1,
        reason: `webgpu-device-lost: ${reason}`,
        retryAtMs: this.now() + this.cooldownMs,
      };
      this.syncBufferVramBytes(0);
      this.syncPointCloudVramBytes(0, 0, 0);
      this.clearAtlasBudget();
      this.emit();
    }
  }

  dispose(): void {
    const prev = this.state;
    this.state = { kind: "idle", generation: prev.generation + 1 };
    this.bufferBytes = 0;
    this.vectorMaskBytes = 0;
    this.pointCloudBytes = 0;
    this.clearAtlasBudget();
    this.ingestedVideoFrames = 0;
    this.closedVideoFrames = 0;
    this.externalImportFailures = 0;
    this.gpuVectorShapeCount = 0;
    this.gpuMaskTileCount = 0;
    this.lastPickLatencyMs = null;
    this.octreeActiveNodeCount = 0;
    this.octreeActivePointCount = 0;
    this.lastCuboidFitMs = null;
    this.activeBackend = "legacy-canvas2d";
    this.bufferBudgetHandle?.dispose();
    this.bufferBudgetHandle = null;
    this.atlasBudgetHandle?.dispose();
    this.atlasBudgetHandle = null;
    if (prev.kind === "ready") {
      try {
        prev.session.root.destroy();
      } catch {
        prev.session.device.destroy();
      }
    }
    this.emit();
  }
}

let sharedRuntime: WorkbenchGpuRuntime | null = null;

function bindDiagnosticsProbe(runtime: WorkbenchGpuRuntime): void {
  if (!GPU_DIAGNOSTICS_ENABLED || typeof window === "undefined") return;
  window.__workbenchGpuDiagnostics = {
    getStatus: () => runtime.getStatus(),
    simulateDeviceLossForTesting: (reason) => runtime.simulateDeviceLossForTesting(reason),
    resetForTesting: () => resetWorkbenchGpuRuntimeForTests(),
  };
}

export function getWorkbenchGpuRuntime(): WorkbenchGpuRuntime {
  if (!sharedRuntime) {
    sharedRuntime = new WorkbenchGpuRuntime();
    bindDiagnosticsProbe(sharedRuntime);
  }
  return sharedRuntime;
}

export function resetWorkbenchGpuRuntimeForTests(): void {
  sharedRuntime?.dispose();
  sharedRuntime = null;
  if (GPU_DIAGNOSTICS_ENABLED && typeof window !== "undefined") {
    delete window.__workbenchGpuDiagnostics;
  }
}
