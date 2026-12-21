import tgpu, { type TgpuRoot } from "typegpu";
import {
  isSoftwareAdapter,
  type WorkbenchGpuAdapterInfo,
  type WorkbenchGpuBackendKind,
  type WorkbenchGpuDomain,
} from "./schemas";

const MAX_REQUESTED_BUFFER_SIZE = 1024 * 1024 * 1024;
const MAX_REQUESTED_STORAGE_BINDING_SIZE = 1024 * 1024 * 1024;
const MAX_REQUESTED_TEXTURE_DIM_2D = 16_384;
const MAX_REQUESTED_TEXTURE_ARRAY_LAYERS = 256;
const MAX_REQUESTED_COMPUTE_WORKGROUPS = 65_535;

export const REQUESTED_ADAPTER_FEATURES: readonly string[] = [
  "core-features-and-limits",
  "float32-filterable",
  "depth32float-stencil8",
  "depth-clip-control",
  "timestamp-query",
];

export type GpuDeviceNavigatorLike = Pick<GPU, "requestAdapter"> &
  Partial<Pick<GPU, "getPreferredCanvasFormat">>;

export interface GpuCoreReadySession {
  readonly generation: number;
  readonly root: TgpuRoot;
  readonly device: GPUDevice;
  readonly adapterInfo: WorkbenchGpuAdapterInfo;
  readonly hasTimestampQuery: boolean;
  readonly hasCoreFeaturesAndLimits: boolean;
  readonly negotiatedFeatures: readonly string[];
  readonly preferredFormat: GPUTextureFormat;
}

export type GpuBufferAllocation =
  | { readonly kind: "media"; readonly bytes: number }
  | {
      readonly kind: "vectors";
      readonly bytes: number;
      readonly shapes: number;
      readonly tiles: number;
    }
  | {
      readonly kind: "point-cloud";
      readonly bytes: number;
      readonly nodes: number;
      readonly points: number;
    };

export interface GpuBufferRegistrationHandle {
  sync(allocation: GpuBufferAllocation): void;
  dispose(): void;
}

export interface GpuAtlasRegistrationHandle {
  syncBytes(bytes: number): void;
  dispose(): void;
}

export interface GpuSessionResourceHost {
  registerTileAtlas(
    evict: (targetBytes: number) => number,
    domain?: WorkbenchGpuDomain | null,
    generation?: number | null,
  ): GpuAtlasRegistrationHandle;
  registerBuffers(
    owner?: "media" | "point-cloud",
    domain?: WorkbenchGpuDomain,
    generation?: number | null,
  ): GpuBufferRegistrationHandle;
  recordFrameTelemetry(metrics: {
    backend: WorkbenchGpuBackendKind;
    mainSubmitMs: number;
    gpuPassMs?: number | null;
    generation?: number;
  }): void;
  recordVideoExternalTelemetry(delta: {
    ingested?: number;
    closed?: number;
    failures?: number;
  }): void;
  recordPickTelemetry(latencyMs: number): void;
}

export type GpuCoreAcquireResult =
  | { readonly kind: "ready"; readonly session: GpuCoreReadySession }
  | { readonly kind: "aborted" }
  | {
      readonly kind: "unavailable";
      readonly reason: string;
      readonly rejectedSoftwareAdapter: boolean;
    }
  | { readonly kind: "failed"; readonly reason: string };

export interface GpuCoreRequestSessionOptions {
  readonly generation: number;
  readonly gpu?: GpuDeviceNavigatorLike | null;
  readonly signal?: AbortSignal;
  readonly isStillCurrent?: () => boolean;
  readonly onDeviceLost?: (reason: string) => void;
  readonly onUncapturedError?: (reason: string) => void;
}

export interface GpuCoreAccountingSnapshot {
  readonly bufferBytes: number;
  readonly atlasBytes: number;
  readonly allocatedVramBytes: number;
  readonly retiredDomainBufferBytes: number;
  readonly renderedFrames: number;
  readonly lastGpuPassMs: number | null;
  readonly lastMainSubmitMs: number | null;
  readonly ingestedVideoFrames: number;
  readonly closedVideoFrames: number;
  readonly externalImportFailures: number;
  readonly gpuVectorShapeCount: number;
  readonly gpuMaskTileCount: number;
  readonly lastPickLatencyMs: number | null;
  readonly pointCloudVramBytes: number;
  readonly octreeActiveNodeCount: number;
  readonly octreeActivePointCount: number;
  readonly lastCuboidFitMs: number | null;
}

export interface GpuCoreDeviceLossEvent {
  readonly generation: number;
  readonly reason: string;
  readonly destroyDevice: boolean;
}

export interface GpuDeviceSessionCoreOptions {
  readonly gpu?: GpuDeviceNavigatorLike | null;
  readonly onBufferBytesChange?: (bytes: number) => void;
  readonly onAtlasBytesChange?: (bytes: number) => void;
  readonly onLedgerChange?: () => void;
  readonly onDeviceLost?: (event: GpuCoreDeviceLossEvent) => void;
  readonly onBackendChange?: (backend: WorkbenchGpuBackendKind) => void;
}

interface TrackedBufferAllocation {
  allocation: GpuBufferAllocation;
  readonly domain: WorkbenchGpuDomain;
  readonly generation: number | null;
}

interface TrackedAtlasEntry {
  readonly evict: (targetBytes: number) => number;
  readonly domain: WorkbenchGpuDomain | null;
  readonly generation: number | null;
  bytes: number;
}

export function resolveGpuNavigator(
  explicitGpu?: GpuDeviceNavigatorLike | null,
): GpuDeviceNavigatorLike | null {
  if (explicitGpu !== undefined) return explicitGpu;
  const nav = globalThis.navigator as (Navigator & { gpu?: GpuDeviceNavigatorLike }) | undefined;
  if (!nav || !("gpu" in nav)) return null;
  return nav.gpu ?? null;
}

export function extractGpuAdapterInfo(adapter: GPUAdapter): WorkbenchGpuAdapterInfo {
  const extended = adapter as GPUAdapter & {
    info?: {
      vendor?: string;
      architecture?: string;
      device?: string;
      description?: string;
      isFallbackAdapter?: boolean;
    };
    isFallbackAdapter?: boolean;
  };
  const info = extended.info;
  const fallbackFlag =
    typeof info?.isFallbackAdapter === "boolean"
      ? info.isFallbackAdapter
      : typeof extended.isFallbackAdapter === "boolean"
        ? Boolean(extended.isFallbackAdapter)
        : null;
  return {
    vendor: info?.vendor ? String(info.vendor) : null,
    architecture: info?.architecture ? String(info.architecture) : null,
    device: info?.device ? String(info.device) : null,
    description: info?.description ? String(info.description) : null,
    isFallbackAdapter: fallbackFlag,
  };
}

export function negotiateGpuRequiredFeatures(adapter: GPUAdapter): GPUFeatureName[] {
  const features = adapter.features;
  if (!features || typeof features.has !== "function") return [];
  const requested: GPUFeatureName[] = [];
  for (const name of REQUESTED_ADAPTER_FEATURES) {
    if (features.has(name)) {
      requested.push(name as GPUFeatureName);
    }
  }
  return requested;
}

function readFinitePositiveLimit(
  limits: GPUSupportedLimits | undefined,
  key: string,
): number | null {
  if (!limits) return null;
  const raw = (limits as unknown as Record<string, unknown>)[key];
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return null;
  return Math.floor(raw);
}

export function negotiateGpuRequiredLimits(
  adapter: GPUAdapter,
): Record<string, number> | undefined {
  const adapterLimits = (adapter as GPUAdapter & { limits?: GPUSupportedLimits }).limits;
  if (!adapterLimits) return undefined;
  const required: Record<string, number> = {};

  const maxBufferSize = readFinitePositiveLimit(adapterLimits, "maxBufferSize");
  if (maxBufferSize !== null) {
    required.maxBufferSize = Math.min(MAX_REQUESTED_BUFFER_SIZE, maxBufferSize);
  }

  const maxStorageBinding = readFinitePositiveLimit(adapterLimits, "maxStorageBufferBindingSize");
  if (maxStorageBinding !== null) {
    const bufferCap = required.maxBufferSize ?? maxStorageBinding;
    const clamped = Math.min(MAX_REQUESTED_STORAGE_BINDING_SIZE, maxStorageBinding, bufferCap);
    const aligned = Math.floor(clamped / 4) * 4;
    if (aligned > 0) {
      required.maxStorageBufferBindingSize = aligned;
    }
  }

  const maxTex2D = readFinitePositiveLimit(adapterLimits, "maxTextureDimension2D");
  if (maxTex2D !== null) {
    required.maxTextureDimension2D = Math.min(MAX_REQUESTED_TEXTURE_DIM_2D, maxTex2D);
  }

  const maxTexLayers = readFinitePositiveLimit(adapterLimits, "maxTextureArrayLayers");
  if (maxTexLayers !== null) {
    required.maxTextureArrayLayers = Math.min(MAX_REQUESTED_TEXTURE_ARRAY_LAYERS, maxTexLayers);
  }

  const maxWorkgroups = readFinitePositiveLimit(adapterLimits, "maxComputeWorkgroupsPerDimension");
  if (maxWorkgroups !== null) {
    required.maxComputeWorkgroupsPerDimension = Math.min(
      MAX_REQUESTED_COMPUTE_WORKGROUPS,
      maxWorkgroups,
    );
  }

  return Object.keys(required).length > 0 ? required : undefined;
}

export function destroyGpuSessionResources(
  session: Pick<GpuCoreReadySession, "root" | "device">,
): void {
  try {
    session.root.destroy();
  } catch {
    void 0;
  } finally {
    try {
      session.device.destroy();
    } catch {
      void 0;
    }
  }
}

export class GpuDeviceSessionCore implements GpuSessionResourceHost {
  private readonly explicitGpu: GpuDeviceNavigatorLike | null | undefined;
  private readonly onBufferBytesChange?: (bytes: number) => void;
  private readonly onAtlasBytesChange?: (bytes: number) => void;
  private readonly onLedgerChange?: () => void;
  private readonly onDeviceLost?: (event: GpuCoreDeviceLossEvent) => void;
  private readonly onBackendChange?: (backend: WorkbenchGpuBackendKind) => void;

  private standaloneSession: GpuCoreReadySession | null = null;
  private standaloneGeneration = 0;
  private readonly allocations = new Map<symbol, TrackedBufferAllocation>();
  private readonly tileAtlases = new Set<TrackedAtlasEntry>();
  private bufferBytes = 0;
  private activeBackend: WorkbenchGpuBackendKind = "legacy-canvas2d";
  private renderedFrames = 0;
  private lastGpuPassMs: number | null = null;
  private lastMainSubmitMs: number | null = null;
  private ingestedVideoFrames = 0;
  private closedVideoFrames = 0;
  private externalImportFailures = 0;
  private lastPickLatencyMs: number | null = null;
  private lastCuboidFitMs: number | null = null;
  private disposed = false;

  constructor(options?: GpuDeviceSessionCoreOptions) {
    this.explicitGpu = options?.gpu;
    this.onBufferBytesChange = options?.onBufferBytesChange;
    this.onAtlasBytesChange = options?.onAtlasBytesChange;
    this.onLedgerChange = options?.onLedgerChange;
    this.onDeviceLost = options?.onDeviceLost;
    this.onBackendChange = options?.onBackendChange;
  }

  getGpuNavigator(): GpuDeviceNavigatorLike | null {
    return resolveGpuNavigator(this.explicitGpu);
  }

  getActiveStandaloneSession(): GpuCoreReadySession | null {
    return this.standaloneSession;
  }

  getActiveBackend(): WorkbenchGpuBackendKind {
    return this.activeBackend;
  }

  setActiveBackend(backend: WorkbenchGpuBackendKind, notify = true): void {
    if (this.activeBackend === backend) return;
    this.activeBackend = backend;
    if (notify) this.onBackendChange?.(backend);
  }

  get allocatedBufferBytes(): number {
    return this.bufferBytes;
  }

  get allocatedAtlasBytes(): number {
    let bytes = 0;
    for (const atlas of this.tileAtlases) bytes += atlas.bytes;
    return bytes;
  }

  async requestReadySession(options: GpuCoreRequestSessionOptions): Promise<GpuCoreAcquireResult> {
    const gpu = options.gpu !== undefined ? options.gpu : this.getGpuNavigator();
    if (!gpu || typeof gpu.requestAdapter !== "function") {
      return {
        kind: "unavailable",
        reason: "webgpu-navigator-unavailable",
        rejectedSoftwareAdapter: false,
      };
    }

    const stillActive = () =>
      !this.disposed && !options.signal?.aborted && (options.isStillCurrent?.() ?? true);

    try {
      const adapter = await gpu.requestAdapter({ powerPreference: "high-performance" });
      if (!stillActive()) {
        return { kind: "aborted" };
      }
      if (!adapter) {
        return {
          kind: "unavailable",
          reason: "webgpu-adapter-unavailable",
          rejectedSoftwareAdapter: false,
        };
      }

      const adapterInfo = extractGpuAdapterInfo(adapter);
      if (isSoftwareAdapter(adapterInfo)) {
        return {
          kind: "unavailable",
          reason: "webgpu-software-adapter",
          rejectedSoftwareAdapter: true,
        };
      }

      const requiredFeatures = negotiateGpuRequiredFeatures(adapter);
      const requiredLimits = negotiateGpuRequiredLimits(adapter);
      const deviceDescriptor: GPUDeviceDescriptor = requiredLimits
        ? { requiredFeatures, requiredLimits }
        : { requiredFeatures };
      const device = await adapter.requestDevice(deviceDescriptor);

      if (!stillActive()) {
        try {
          device.destroy();
        } catch {
          void 0;
        }
        return { kind: "aborted" };
      }

      const root = tgpu.initFromDevice({ device });
      const preferredFormat =
        typeof gpu.getPreferredCanvasFormat === "function"
          ? gpu.getPreferredCanvasFormat()
          : "rgba8unorm";
      const hasTimestampQuery =
        typeof device.features?.has === "function"
          ? device.features.has("timestamp-query")
          : requiredFeatures.includes("timestamp-query");
      const hasCoreFeaturesAndLimits =
        typeof device.features?.has === "function"
          ? device.features.has("core-features-and-limits")
          : requiredFeatures.includes("core-features-and-limits" as GPUFeatureName);

      const session: GpuCoreReadySession = {
        generation: options.generation,
        root,
        device,
        adapterInfo,
        hasTimestampQuery,
        hasCoreFeaturesAndLimits,
        negotiatedFeatures: [...requiredFeatures],
        preferredFormat,
      };

      if (device.lost && typeof device.lost.then === "function") {
        void device.lost.then((info) => {
          if (this.disposed) return;
          const reason = [info.reason, info.message].filter(Boolean).join(": ") || "device-lost";
          const formatted = `webgpu-device-lost: ${reason}`;
          options.onDeviceLost?.(formatted);
        });
      }

      if (typeof device.addEventListener === "function") {
        device.addEventListener("uncapturederror", (event) => {
          if (this.disposed) return;
          const gpuErr = (event as GPUUncapturedErrorEvent).error;
          const msg = gpuErr?.message || "uncaptured-gpu-error";
          const formatted = `webgpu-uncaptured-error: ${msg}`;
          options.onUncapturedError?.(formatted);
        });
      }

      return { kind: "ready", session };
    } catch (error) {
      if (!stillActive()) {
        return { kind: "aborted" };
      }
      const msg = error instanceof Error ? error.message : String(error);
      return { kind: "failed", reason: `webgpu-init-failed: ${msg}` };
    }
  }

  async acquireStandaloneSession(signal?: AbortSignal): Promise<GpuCoreAcquireResult> {
    if (this.disposed) return { kind: "aborted" };
    if (this.standaloneSession) {
      return { kind: "ready", session: this.standaloneSession };
    }
    const generation = ++this.standaloneGeneration;
    const result = await this.requestReadySession({
      generation,
      signal,
      isStillCurrent: () => !this.disposed && this.standaloneGeneration === generation,
      onDeviceLost: (reason) => {
        if (this.standaloneSession?.generation !== generation) return;
        this.handleStandaloneDeviceLoss(generation, reason, false);
      },
      onUncapturedError: (reason) => {
        if (this.standaloneSession?.generation !== generation) return;
        this.handleStandaloneDeviceLoss(generation, reason, true);
      },
    });
    if (result.kind === "ready") {
      this.standaloneSession = result.session;
      this.setActiveBackend("webgpu");
    }
    return result;
  }

  private handleStandaloneDeviceLoss(
    generation: number,
    reason: string,
    destroyDevice: boolean,
  ): void {
    const prev = this.standaloneSession;
    this.standaloneSession = null;
    this.standaloneGeneration = Math.max(this.standaloneGeneration, generation) + 1;
    this.clearAllNonDetachedAllocations();
    this.clearAtlasBudget();
    if (this.activeBackend === "webgpu") {
      this.setActiveBackend("legacy-canvas2d");
    }
    if (destroyDevice && prev) {
      destroyGpuSessionResources(prev);
    }
    this.onDeviceLost?.({ generation, reason, destroyDevice });
  }

  disposeStandaloneSession(): void {
    const prev = this.standaloneSession;
    this.standaloneSession = null;
    this.standaloneGeneration += 1;
    this.clearAllAllocations();
    this.clearAtlasBudget();
    if (prev) {
      destroyGpuSessionResources(prev);
    }
    if (this.activeBackend === "webgpu") {
      this.setActiveBackend("legacy-canvas2d");
    }
  }

  registerTileAtlas(
    evict: (targetBytes: number) => number,
    domain: WorkbenchGpuDomain | null = null,
    generation: number | null = this.standaloneSession?.generation ?? null,
  ): GpuAtlasRegistrationHandle {
    const atlas: TrackedAtlasEntry = {
      evict,
      domain,
      generation,
      bytes: 0,
    };
    this.tileAtlases.add(atlas);
    return {
      syncBytes: (bytes) => {
        if (!this.tileAtlases.has(atlas) || atlas.bytes === bytes) return;
        atlas.bytes = bytes;
        this.onAtlasBytesChange?.(this.allocatedAtlasBytes);
        this.onLedgerChange?.();
      },
      dispose: () => {
        if (this.tileAtlases.delete(atlas) && atlas.bytes > 0) {
          this.onAtlasBytesChange?.(this.allocatedAtlasBytes);
          this.onLedgerChange?.();
        }
      },
    };
  }

  evictAtlases(targetBytes: number): number {
    let freed = 0;
    for (const atlas of this.tileAtlases) {
      freed += atlas.evict(Math.max(0, targetBytes - freed));
      if (freed >= targetBytes) break;
    }
    return freed;
  }

  clearAtlasBudget(): void {
    this.tileAtlases.clear();
    this.onAtlasBytesChange?.(0);
    this.onLedgerChange?.();
  }

  clearGenerationAtlases(generation: number, domain: WorkbenchGpuDomain): void {
    let changed = false;
    for (const atlas of [...this.tileAtlases]) {
      if (atlas.generation === generation || atlas.domain === domain) {
        this.tileAtlases.delete(atlas);
        changed = true;
      }
    }
    if (changed) {
      this.onAtlasBytesChange?.(this.allocatedAtlasBytes);
    }
  }

  registerBuffers(
    owner: "media" | "point-cloud" = "media",
    domain: WorkbenchGpuDomain = owner === "point-cloud" ? "3d-multimodal" : "2d-media",
    generation: number | null = this.standaloneSession?.generation ?? null,
  ): GpuBufferRegistrationHandle {
    const id = Symbol();
    this.allocations.set(id, {
      allocation:
        owner === "point-cloud"
          ? { kind: owner, bytes: 0, nodes: 0, points: 0 }
          : { kind: owner, bytes: 0 },
      domain,
      generation,
    });
    return {
      sync: (allocation) => {
        const previous = this.allocations.get(id);
        if (!previous) return;
        const prevBytes = previous.allocation.bytes;
        previous.allocation = allocation;
        if (allocation.bytes === prevBytes) return;
        this.bufferBytes += allocation.bytes - prevBytes;
        this.onBufferBytesChange?.(this.bufferBytes);
        this.onLedgerChange?.();
      },
      dispose: () => {
        const previous = this.allocations.get(id);
        if (!previous) return;
        this.allocations.delete(id);
        this.bufferBytes -= previous.allocation.bytes;
        this.onBufferBytesChange?.(this.bufferBytes);
        this.onLedgerChange?.();
      },
    };
  }

  clearGenerationAllocations(generation: number, domain: WorkbenchGpuDomain): void {
    let freed = 0;
    for (const [id, tracked] of this.allocations) {
      if (tracked.generation === generation || tracked.domain === domain) {
        this.allocations.delete(id);
        freed += tracked.allocation.bytes;
      }
    }
    if (freed !== 0) {
      this.bufferBytes -= freed;
      this.onBufferBytesChange?.(this.bufferBytes);
    }
    this.clearGenerationAtlases(generation, domain);
    this.onLedgerChange?.();
  }

  clearAllNonDetachedAllocations(): void {
    let freed = 0;
    for (const [id, tracked] of this.allocations) {
      if (tracked.allocation.kind === "point-cloud" && tracked.generation === null) continue;
      this.allocations.delete(id);
      freed += tracked.allocation.bytes;
    }
    if (freed !== 0) {
      this.bufferBytes -= freed;
    }
    this.onBufferBytesChange?.(this.bufferBytes);
  }

  clearAllAllocations(): void {
    this.allocations.clear();
    this.bufferBytes = 0;
    this.onBufferBytesChange?.(0);
  }

  computeRetiredDomainBufferBytes(
    activeDomain: WorkbenchGpuDomain | null,
    activeGeneration: number | null,
  ): number {
    let retired = 0;
    for (const tracked of this.allocations.values()) {
      const isRetiredGen =
        tracked.generation !== null &&
        (activeGeneration === null || tracked.generation !== activeGeneration);
      const isRetiredDomain = activeDomain !== null && tracked.domain !== activeDomain;
      if (isRetiredGen || isRetiredDomain) {
        retired += tracked.allocation.bytes;
      }
    }
    for (const atlas of this.tileAtlases) {
      const isRetiredGen =
        atlas.generation !== null &&
        (activeGeneration === null || atlas.generation !== activeGeneration);
      const isRetiredDomain =
        activeDomain !== null && atlas.domain !== null && atlas.domain !== activeDomain;
      if (isRetiredGen || isRetiredDomain) {
        retired += atlas.bytes;
      }
    }
    return retired;
  }

  collectGenerationByteTotals(
    activeGeneration: number | null,
  ): Map<number, { allocatedBytes: number; retiredBytes: number }> {
    const totals = new Map<number, { allocatedBytes: number; retiredBytes: number }>();
    const add = (generation: number | null, bytes: number) => {
      if (generation === null) return;
      let entry = totals.get(generation);
      if (!entry) {
        entry = { allocatedBytes: 0, retiredBytes: 0 };
        totals.set(generation, entry);
      }
      entry.allocatedBytes += bytes;
      if (activeGeneration !== generation) {
        entry.retiredBytes += bytes;
      }
    };
    for (const tracked of this.allocations.values()) {
      add(tracked.generation, tracked.allocation.bytes);
    }
    for (const atlas of this.tileAtlases) {
      add(atlas.generation, atlas.bytes);
    }
    return totals;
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
    generation?: number;
  }): void {
    const prevBackend = this.activeBackend;
    this.activeBackend = metrics.backend;
    this.renderedFrames += 1;
    this.lastMainSubmitMs = metrics.mainSubmitMs;
    if (metrics.gpuPassMs !== undefined) {
      this.lastGpuPassMs = metrics.gpuPassMs;
    }
    if (prevBackend !== metrics.backend) {
      this.onBackendChange?.(metrics.backend);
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

  getAccountingSnapshot(
    activeDomain: WorkbenchGpuDomain | null,
    activeGeneration: number | null,
  ): GpuCoreAccountingSnapshot {
    const atlasBytes = this.allocatedAtlasBytes;
    const allocatedVramBytes = this.bufferBytes + atlasBytes;
    const retiredDomainBufferBytes = this.computeRetiredDomainBufferBytes(
      activeDomain,
      activeGeneration,
    );
    let gpuVectorShapeCount = 0;
    let gpuMaskTileCount = 0;
    let pointCloudVramBytes = 0;
    let octreeActiveNodeCount = 0;
    let octreeActivePointCount = 0;
    for (const tracked of this.allocations.values()) {
      const { allocation } = tracked;
      if (allocation.kind === "vectors") {
        gpuVectorShapeCount += allocation.shapes;
        gpuMaskTileCount += allocation.tiles;
      } else if (allocation.kind === "point-cloud") {
        pointCloudVramBytes += allocation.bytes;
        octreeActiveNodeCount += allocation.nodes;
        octreeActivePointCount += allocation.points;
      }
    }
    return {
      bufferBytes: this.bufferBytes,
      atlasBytes,
      allocatedVramBytes,
      retiredDomainBufferBytes,
      renderedFrames: this.renderedFrames,
      lastGpuPassMs: this.lastGpuPassMs,
      lastMainSubmitMs: this.lastMainSubmitMs,
      ingestedVideoFrames: this.ingestedVideoFrames,
      closedVideoFrames: this.closedVideoFrames,
      externalImportFailures: this.externalImportFailures,
      gpuVectorShapeCount,
      gpuMaskTileCount,
      lastPickLatencyMs: this.lastPickLatencyMs,
      pointCloudVramBytes,
      octreeActiveNodeCount,
      octreeActivePointCount,
      lastCuboidFitMs: this.lastCuboidFitMs,
    };
  }

  resetTelemetry(): void {
    this.ingestedVideoFrames = 0;
    this.closedVideoFrames = 0;
    this.externalImportFailures = 0;
    this.lastPickLatencyMs = null;
    this.lastCuboidFitMs = null;
    this.activeBackend = "legacy-canvas2d";
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const prev = this.standaloneSession;
    this.standaloneSession = null;
    this.standaloneGeneration += 1;
    this.clearAllAllocations();
    this.clearAtlasBudget();
    this.resetTelemetry();
    if (prev) {
      destroyGpuSessionResources(prev);
    }
  }
}
