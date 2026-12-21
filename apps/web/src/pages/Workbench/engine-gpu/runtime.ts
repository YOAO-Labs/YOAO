import tgpu, { type TgpuRoot } from "typegpu";
import {
  getWorkbenchMediaBudget,
  registerExternalMediaCache,
  type ExternalMediaCacheHandle,
} from "../stage/shared/workbenchMediaBudget";
import type { RasterResourceCoordinator } from "../stage/shared/rasterResourceCoordinator";
import { readUnifiedWebGpuExperiment } from "./unifiedGpuExperiment";
import {
  isSoftwareAdapter,
  type WorkbenchGpuAdapterInfo,
  type WorkbenchGpuBackendKind,
  type WorkbenchGpuCircuitState,
  type WorkbenchGpuDomain,
  type WorkbenchGpuGenerationLifecycleState,
  type WorkbenchGpuGenerationRecord,
  type WorkbenchGpuHandoffTelemetry,
  type WorkbenchGpuOwnerKind,
  type WorkbenchGpuStatus,
} from "./schemas";

const DEFAULT_COOLDOWN_MS = 30_000;
const DEFAULT_WORKBENCH_ID = "default-workbench";
const MAX_REQUESTED_BUFFER_SIZE = 1024 * 1024 * 1024;
const MAX_REQUESTED_STORAGE_BINDING_SIZE = 1024 * 1024 * 1024;
const MAX_REQUESTED_TEXTURE_DIM_2D = 16_384;
const MAX_REQUESTED_TEXTURE_ARRAY_LAYERS = 256;
const MAX_REQUESTED_COMPUTE_WORKGROUPS = 65_535;
const MAX_GENERATION_HISTORY = 64;

const REQUESTED_ADAPTER_FEATURES: readonly string[] = [
  "core-features-and-limits",
  "float32-filterable",
  "depth32float-stencil8",
  "depth-clip-control",
  "timestamp-query",
];

const GPU_DIAGNOSTICS_ENABLED =
  typeof import.meta !== "undefined" &&
  Boolean(import.meta.env?.DEV || import.meta.env?.MODE === "e2e");

export interface WorkbenchGpuReadySession {
  readonly generation: number;
  readonly workbenchId: string;
  readonly domain: WorkbenchGpuDomain;
  readonly root: TgpuRoot;
  readonly device: GPUDevice;
  readonly adapterInfo: WorkbenchGpuAdapterInfo;
  readonly hasTimestampQuery: boolean;
  readonly hasCoreFeaturesAndLimits: boolean;
  readonly negotiatedFeatures: readonly string[];
  readonly preferredFormat: GPUTextureFormat;
}

export interface AcquireWorkbenchGpuSessionOptions {
  readonly domain?: WorkbenchGpuDomain;
  readonly workbenchId?: string;
  readonly waitForRetirement?: boolean;
}

export interface WorkbenchGpuDomainRetirementContext {
  readonly generation: number;
  readonly workbenchId: string;
  readonly domain: WorkbenchGpuDomain;
  readonly reason: string;
}

export type WorkbenchGpuDomainRetirementHandler = (
  context: WorkbenchGpuDomainRetirementContext,
) => void | boolean | Promise<void | boolean>;

export interface WorkbenchGpuExternalLease {
  readonly generation: number;
  readonly workbenchId: string;
  readonly domain: WorkbenchGpuDomain;
  readonly leaseId: string;
}

export interface WorkbenchGpuTaskHandle {
  readonly generation: number;
  readonly domain: WorkbenchGpuDomain;
  readonly signal: AbortSignal;
  finish(): void;
}

export type WorkbenchGpuLifecycleState =
  | { readonly kind: "idle"; readonly generation: number }
  | {
      readonly kind: "initializing";
      readonly generation: number;
      readonly domain: WorkbenchGpuDomain;
      readonly promise: Promise<WorkbenchGpuReadySession | null>;
      readonly settledPromise: Promise<void>;
      readonly abortController: AbortController;
    }
  | {
      readonly kind: "ready";
      readonly generation: number;
      readonly domain: WorkbenchGpuDomain;
      readonly session: WorkbenchGpuReadySession;
      readonly abortController: AbortController;
    }
  | {
      readonly kind: "external-active";
      readonly generation: number;
      readonly domain: WorkbenchGpuDomain;
      readonly leaseId: string;
      readonly abortController: AbortController;
    }
  | {
      readonly kind: "retiring";
      readonly generation: number;
      readonly domain: WorkbenchGpuDomain;
      readonly ownerKind: WorkbenchGpuOwnerKind;
      readonly nextDomain: WorkbenchGpuDomain | null;
      readonly confirmationPending: boolean;
      readonly session: WorkbenchGpuReadySession | null;
      readonly promise: Promise<void>;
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

export type WorkbenchGpuNavigatorLike = Pick<GPU, "requestAdapter"> &
  Partial<Pick<GPU, "getPreferredCanvasFormat">>;

export interface WorkbenchGpuRuntimeOptions {
  readonly coordinator?: RasterResourceCoordinator;
  readonly now?: () => number;
  readonly cooldownMs?: number;
  readonly gpu?: WorkbenchGpuNavigatorLike | null;
  readonly workbenchId?: string;
}

export interface WorkbenchGpuDiagnosticsApi {
  getStatus(): WorkbenchGpuStatus;
  getHandoffTelemetry(): WorkbenchGpuHandoffTelemetry;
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

function negotiateRequiredFeatures(adapter: GPUAdapter): GPUFeatureName[] {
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

function negotiateRequiredLimits(adapter: GPUAdapter): Record<string, number> | undefined {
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

type BufferAllocation =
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

interface TrackedBufferAllocation {
  allocation: BufferAllocation;
  readonly domain: WorkbenchGpuDomain;
  readonly generation: number | null;
}

interface MutableGenerationRecord {
  readonly generation: number;
  readonly workbenchId: string;
  readonly domain: WorkbenchGpuDomain;
  readonly ownerKind: WorkbenchGpuOwnerKind;
  state: WorkbenchGpuGenerationLifecycleState;
  readonly requestedAtMs: number;
  readyAtMs: number | null;
  retiringAtMs: number | null;
  destroyedAtMs: number | null;
  inFlightTasks: number;
  peakInFlightTasks: number;
  allocatedBytes: number;
  retiredBytes: number;
  reason: string | null;
}

interface TrackedAtlasEntry {
  readonly evict: (targetBytes: number) => number;
  readonly domain: WorkbenchGpuDomain | null;
  readonly generation: number | null;
  bytes: number;
}

export class WorkbenchGpuRuntime {
  private state: WorkbenchGpuLifecycleState = { kind: "idle", generation: 0 };
  private workbenchId: string;
  private desiredWorkbenchId: string;
  private desiredDomain: WorkbenchGpuDomain | null = null;
  private domainSwitchEpoch = 0;
  private lastGeneration = 0;
  private nextLeaseSeq = 0;
  private activeDeviceCount = 0;
  private peakActiveDevices = 0;

  private readonly now: () => number;
  private readonly cooldownMs: number;
  private readonly coordinator: RasterResourceCoordinator;
  private readonly explicitGpu: WorkbenchGpuNavigatorLike | null | undefined;
  private readonly listeners = new Set<() => void>();
  private readonly retirementHandlers = new Map<
    WorkbenchGpuDomain,
    Set<WorkbenchGpuDomainRetirementHandler>
  >([
    ["3d-multimodal", new Set()],
    ["2d-media", new Set()],
  ]);
  private readonly generationRecords = new Map<number, MutableGenerationRecord>();
  private readonly generationOrder: number[] = [];
  private readonly tileAtlases = new Set<TrackedAtlasEntry>();

  private bufferBudgetHandle: ExternalMediaCacheHandle | null = null;
  private atlasBudgetHandle: ExternalMediaCacheHandle | null = null;
  private readonly allocations = new Map<symbol, TrackedBufferAllocation>();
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

  constructor(options?: WorkbenchGpuRuntimeOptions) {
    this.now = options?.now ?? (() => performance.now());
    this.cooldownMs = options?.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    this.coordinator = options?.coordinator ?? getWorkbenchMediaBudget();
    this.explicitGpu = options?.gpu;
    this.workbenchId = options?.workbenchId ?? DEFAULT_WORKBENCH_ID;
    this.desiredWorkbenchId = this.workbenchId;
  }

  private getGpuNavigator(): WorkbenchGpuNavigatorLike | null {
    if (this.explicitGpu !== undefined) return this.explicitGpu;
    if (typeof navigator === "undefined" || !("gpu" in navigator)) return null;
    return navigator.gpu ?? null;
  }

  private allocateGeneration(
    domain: WorkbenchGpuDomain,
    ownerKind: WorkbenchGpuOwnerKind,
    workbenchId: string,
  ): number {
    this.lastGeneration += 1;
    const generation = this.lastGeneration;
    const record: MutableGenerationRecord = {
      generation,
      workbenchId,
      domain,
      ownerKind,
      state: "requested",
      requestedAtMs: this.now(),
      readyAtMs: null,
      retiringAtMs: null,
      destroyedAtMs: null,
      inFlightTasks: 0,
      peakInFlightTasks: 0,
      allocatedBytes: 0,
      retiredBytes: 0,
      reason: null,
    };
    this.generationRecords.set(generation, record);
    this.generationOrder.push(generation);
    while (this.generationOrder.length > MAX_GENERATION_HISTORY) {
      const oldest = this.generationOrder.shift();
      if (oldest !== undefined) this.generationRecords.delete(oldest);
    }
    return generation;
  }

  private ensureBudgetHandles(): void {
    if (!this.bufferBudgetHandle) {
      this.bufferBudgetHandle = registerExternalMediaCache(this.coordinator, {
        owner: "workbench-gpu-core:buffers",
        category: "gpu-buffer",
        priority: 2,
        evictableBytes: () => 0,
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

  getWorkbenchId(): string {
    return this.workbenchId;
  }

  getActiveDomain(): WorkbenchGpuDomain | null {
    if (
      this.state.kind === "ready" ||
      this.state.kind === "initializing" ||
      this.state.kind === "external-active"
    ) {
      return this.state.domain;
    }
    return null;
  }

  getActiveGeneration(): number | null {
    if (
      this.state.kind === "ready" ||
      this.state.kind === "initializing" ||
      this.state.kind === "external-active"
    ) {
      return this.state.generation;
    }
    return null;
  }

  getActiveSession(): WorkbenchGpuReadySession | null {
    return this.state.kind === "ready" ? this.state.session : null;
  }

  getCircuitState(): WorkbenchGpuCircuitState {
    if (this.state.kind === "cooldown") {
      const remaining = this.state.retryAtMs - this.now();
      if (remaining <= 0) {
        return { kind: "open", reason: null, retryAtMs: null, cooldownRemainingMs: 0 };
      }
      return {
        kind: "cooldown",
        reason: this.state.reason,
        retryAtMs: this.state.retryAtMs,
        cooldownRemainingMs: Math.ceil(remaining),
      };
    }
    if (this.state.kind === "unavailable") {
      return {
        kind: "unavailable",
        reason: this.state.reason,
        retryAtMs: null,
        cooldownRemainingMs: 0,
      };
    }
    return { kind: "open", reason: null, retryAtMs: null, cooldownRemainingMs: 0 };
  }

  isCurrentSession(session: WorkbenchGpuReadySession): boolean {
    return (
      this.state.kind === "ready" &&
      this.state.session === session &&
      this.state.generation === session.generation
    );
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  registerDomainRetirementHandler(
    domain: WorkbenchGpuDomain,
    handler: WorkbenchGpuDomainRetirementHandler,
  ): () => void {
    const handlers = this.retirementHandlers.get(domain);
    handlers?.add(handler);
    return () => {
      handlers?.delete(handler);
    };
  }

  beginTask(generation: number): WorkbenchGpuTaskHandle | null {
    if (this.state.kind !== "ready" || this.state.generation !== generation) {
      return null;
    }
    const record = this.generationRecords.get(generation);
    if (!record || record.state !== "ready") return null;
    record.inFlightTasks += 1;
    record.peakInFlightTasks = Math.max(record.peakInFlightTasks, record.inFlightTasks);
    let finished = false;
    const { domain, abortController } = this.state;
    return {
      generation,
      domain,
      signal: abortController.signal,
      finish: () => {
        if (finished) return;
        finished = true;
        const current = this.generationRecords.get(generation);
        if (current && current.inFlightTasks > 0) {
          current.inFlightTasks -= 1;
        }
      },
    };
  }

  registerTileAtlas(evict: (targetBytes: number) => number): ExternalMediaCacheHandle {
    this.ensureBudgetHandles();
    const atlas: TrackedAtlasEntry = {
      evict,
      domain: this.getActiveDomain(),
      generation: this.getActiveGeneration(),
      bytes: 0,
    };
    this.tileAtlases.add(atlas);
    return {
      syncBytes: (bytes) => {
        if (!this.tileAtlases.has(atlas) || atlas.bytes === bytes) return;
        atlas.bytes = bytes;
        this.atlasBudgetHandle?.syncBytes(this.allocatedAtlasBytes);
        this.syncGenerationByteLedger();
      },
      dispose: () => {
        if (this.tileAtlases.delete(atlas) && atlas.bytes > 0) {
          this.atlasBudgetHandle?.syncBytes(this.allocatedAtlasBytes);
          this.syncGenerationByteLedger();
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
    this.syncGenerationByteLedger();
  }

  private clearGenerationAtlases(generation: number, domain: WorkbenchGpuDomain): void {
    let changed = false;
    for (const atlas of [...this.tileAtlases]) {
      if (atlas.generation === generation || atlas.domain === domain) {
        this.tileAtlases.delete(atlas);
        changed = true;
      }
    }
    if (changed) {
      this.atlasBudgetHandle?.syncBytes(this.allocatedAtlasBytes);
    }
  }

  private emit(): void {
    this.listeners.forEach((fn) => fn());
  }

  registerBuffers(
    owner: "media" | "point-cloud" = "media",
    domain?: WorkbenchGpuDomain,
    generation?: number | null,
  ) {
    this.ensureBudgetHandles();
    const id = Symbol();
    const resolvedDomain: WorkbenchGpuDomain =
      domain ?? this.getActiveDomain() ?? (owner === "point-cloud" ? "3d-multimodal" : "2d-media");
    const resolvedGeneration =
      generation !== undefined
        ? generation
        : this.state.kind === "ready" || this.state.kind === "external-active"
          ? this.state.generation
          : null;
    this.allocations.set(id, {
      allocation:
        owner === "point-cloud"
          ? { kind: owner, bytes: 0, nodes: 0, points: 0 }
          : { kind: owner, bytes: 0 },
      domain: resolvedDomain,
      generation: resolvedGeneration,
    });
    return {
      sync: (allocation: BufferAllocation) => {
        const previous = this.allocations.get(id);
        if (!previous) return;
        const prevBytes = previous.allocation.bytes;
        previous.allocation = allocation;
        if (allocation.bytes === prevBytes) return;
        this.bufferBytes += allocation.bytes - prevBytes;
        this.bufferBudgetHandle?.syncBytes(this.bufferBytes);
        this.syncGenerationByteLedger();
      },
      dispose: () => {
        const previous = this.allocations.get(id);
        if (!previous) return;
        this.allocations.delete(id);
        this.bufferBytes -= previous.allocation.bytes;
        this.bufferBudgetHandle?.syncBytes(this.bufferBytes);
        this.syncGenerationByteLedger();
      },
    };
  }

  private computeRetiredDomainBufferBytes(): number {
    const activeDomain = this.getActiveDomain();
    const activeGen = this.getActiveGeneration();
    let retired = 0;
    for (const tracked of this.allocations.values()) {
      const isRetiredGen =
        tracked.generation !== null && (activeGen === null || tracked.generation !== activeGen);
      const isRetiredDomain = activeDomain !== null && tracked.domain !== activeDomain;
      if (isRetiredGen || isRetiredDomain) {
        retired += tracked.allocation.bytes;
      }
    }
    for (const atlas of this.tileAtlases) {
      const isRetiredGen =
        atlas.generation !== null && (activeGen === null || atlas.generation !== activeGen);
      const isRetiredDomain =
        activeDomain !== null && atlas.domain !== null && atlas.domain !== activeDomain;
      if (isRetiredGen || isRetiredDomain) {
        retired += atlas.bytes;
      }
    }
    return retired;
  }

  private syncGenerationByteLedger(): void {
    const activeGen = this.getActiveGeneration();
    for (const record of this.generationRecords.values()) {
      record.allocatedBytes = 0;
      record.retiredBytes = 0;
    }
    for (const tracked of this.allocations.values()) {
      if (tracked.generation === null) continue;
      const record = this.generationRecords.get(tracked.generation);
      if (!record) continue;
      record.allocatedBytes += tracked.allocation.bytes;
      if (activeGen !== tracked.generation) {
        record.retiredBytes += tracked.allocation.bytes;
      }
    }
    for (const atlas of this.tileAtlases) {
      if (atlas.generation === null) continue;
      const record = this.generationRecords.get(atlas.generation);
      if (!record) continue;
      record.allocatedBytes += atlas.bytes;
      if (activeGen !== atlas.generation) {
        record.retiredBytes += atlas.bytes;
      }
    }
  }

  private clearGenerationAllocations(generation: number, domain: WorkbenchGpuDomain): void {
    let freed = 0;
    for (const [id, tracked] of this.allocations) {
      if (tracked.generation === generation || tracked.domain === domain) {
        this.allocations.delete(id);
        freed += tracked.allocation.bytes;
      }
    }
    if (freed !== 0) {
      this.bufferBytes -= freed;
      this.bufferBudgetHandle?.syncBytes(this.bufferBytes);
    }
    this.clearGenerationAtlases(generation, domain);
    this.syncGenerationByteLedger();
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
    if (
      metrics.generation !== undefined &&
      (this.state.kind !== "ready" || this.state.generation !== metrics.generation)
    ) {
      return;
    }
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

  getHandoffTelemetry(): WorkbenchGpuHandoffTelemetry {
    this.syncGenerationByteLedger();
    const generations: WorkbenchGpuGenerationRecord[] = this.generationOrder
      .map((id) => this.generationRecords.get(id))
      .filter((entry): entry is MutableGenerationRecord => entry !== undefined)
      .map((entry) => ({ ...entry }));
    return {
      workbenchId: this.workbenchId,
      activeDomain: this.getActiveDomain(),
      activeGeneration: this.getActiveGeneration(),
      pendingDomain: this.state.kind === "retiring" ? this.state.nextDomain : null,
      activeDeviceCount: this.activeDeviceCount,
      peakActiveDevices: this.peakActiveDevices,
      retiredDomainBufferBytes: this.computeRetiredDomainBufferBytes(),
      generations,
    };
  }

  getStatus(requested = readUnifiedWebGpuExperiment()): WorkbenchGpuStatus {
    const allocatedVramBytes = this.bufferBytes + this.allocatedAtlasBytes;
    const retiredDomainBufferBytes = this.computeRetiredDomainBufferBytes();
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
    const baseCommon = {
      workbenchId: this.workbenchId,
      activeDomain: this.getActiveDomain(),
      activeGeneration: this.getActiveGeneration(),
      activeDeviceCount: this.activeDeviceCount,
      peakActiveDevices: this.peakActiveDevices,
      retiredDomainBufferBytes,
      allocatedVramBytes,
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

    if (this.state.kind === "ready") {
      const { adapterInfo, hasTimestampQuery } = this.state.session;
      return {
        ...baseCommon,
        requested,
        active: requested && this.activeBackend === "webgpu",
        backend: requested ? this.activeBackend : "legacy-canvas2d",
        adapterVendor: adapterInfo.vendor,
        adapterArchitecture: adapterInfo.architecture,
        isFallbackAdapter: adapterInfo.isFallbackAdapter,
        hasTimestampQuery,
        fallbackReason: null,
      };
    }

    const circuit = this.getCircuitState();
    const fallbackReason =
      circuit.kind !== "open"
        ? circuit.reason
        : this.state.kind === "retiring" && this.state.confirmationPending
          ? "webgpu-domain-retirement-pending"
          : null;

    return {
      ...baseCommon,
      requested,
      active: false,
      backend: requested ? this.activeBackend : "legacy-canvas2d",
      adapterVendor: null,
      adapterArchitecture: null,
      isFallbackAdapter: null,
      hasTimestampQuery: false,
      fallbackReason,
    };
  }

  async acquireSession(
    options?: AcquireWorkbenchGpuSessionOptions,
  ): Promise<WorkbenchGpuReadySession | null> {
    const targetWorkbenchId = options?.workbenchId ?? this.workbenchId;
    const targetDomain: WorkbenchGpuDomain =
      options?.domain ?? this.desiredDomain ?? this.getActiveDomain() ?? "3d-multimodal";
    const waitForRetirement = options?.waitForRetirement ?? true;

    if (
      this.state.kind === "ready" &&
      this.state.domain === targetDomain &&
      this.workbenchId === targetWorkbenchId
    ) {
      return this.state.session;
    }
    if (
      this.state.kind === "initializing" &&
      this.state.domain === targetDomain &&
      this.workbenchId === targetWorkbenchId
    ) {
      return this.state.promise;
    }

    const circuit = this.getCircuitState();
    if (circuit.kind === "unavailable" || circuit.kind === "cooldown") {
      return null;
    }
    if (this.state.kind === "cooldown") {
      this.state = { kind: "idle", generation: this.state.generation };
    }

    const needsRetirement =
      this.state.kind === "ready" ||
      this.state.kind === "initializing" ||
      this.state.kind === "external-active" ||
      this.state.kind === "retiring";

    if (needsRetirement) {
      if (this.desiredDomain !== targetDomain || this.desiredWorkbenchId !== targetWorkbenchId) {
        this.desiredDomain = targetDomain;
        this.desiredWorkbenchId = targetWorkbenchId;
        this.domainSwitchEpoch += 1;
      }
      const myEpoch = this.domainSwitchEpoch;

      if (this.state.kind === "retiring" && this.state.confirmationPending) {
        this.state = { ...this.state, nextDomain: targetDomain };
        return null;
      }

      const retirementPromise = this.retireCurrentDomain(
        `domain-handoff:${targetDomain}`,
        targetDomain,
        targetWorkbenchId,
      );

      if (!waitForRetirement) {
        return null;
      }

      await retirementPromise;

      if (this.domainSwitchEpoch !== myEpoch) {
        return null;
      }
      if (this.state.kind === "retiring" || this.activeDeviceCount > 0) {
        return null;
      }
      const postCircuit = this.getCircuitState();
      if (postCircuit.kind !== "open") {
        return null;
      }
      if (
        this.state.kind === "ready" &&
        this.state.domain === targetDomain &&
        this.workbenchId === targetWorkbenchId
      ) {
        return this.state.session;
      }
      if (
        this.state.kind === "initializing" &&
        this.state.domain === targetDomain &&
        this.workbenchId === targetWorkbenchId
      ) {
        return this.state.promise;
      }
    }

    if (this.activeDeviceCount > 0) {
      return null;
    }

    this.workbenchId = targetWorkbenchId;
    this.desiredWorkbenchId = targetWorkbenchId;
    this.desiredDomain = targetDomain;

    const gpu = this.getGpuNavigator();
    if (!gpu || typeof gpu.requestAdapter !== "function") {
      const generation = this.allocateGeneration(targetDomain, "main-thread", targetWorkbenchId);
      const record = this.generationRecords.get(generation);
      if (record) {
        record.state = "failed";
        record.reason = "webgpu-navigator-unavailable";
      }
      this.state = {
        kind: "unavailable",
        generation,
        reason: "webgpu-navigator-unavailable",
      };
      this.emit();
      return null;
    }

    const generation = this.allocateGeneration(targetDomain, "main-thread", targetWorkbenchId);
    const abortController = new AbortController();
    let resolveSettled!: () => void;
    const settledPromise = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });

    const promise = this.initDevice(
      gpu,
      generation,
      targetDomain,
      targetWorkbenchId,
      abortController,
      resolveSettled,
    );
    this.state = {
      kind: "initializing",
      generation,
      domain: targetDomain,
      promise,
      settledPromise,
      abortController,
    };
    this.emit();
    return promise;
  }

  async acquireExternalDomainLease(
    domain: WorkbenchGpuDomain,
    options?: { readonly workbenchId?: string },
  ): Promise<WorkbenchGpuExternalLease | null> {
    const targetWorkbenchId = options?.workbenchId ?? this.workbenchId;
    const circuit = this.getCircuitState();
    if (circuit.kind === "unavailable" || circuit.kind === "cooldown") {
      return null;
    }
    if (this.state.kind === "cooldown") {
      this.state = { kind: "idle", generation: this.state.generation };
    }

    if (
      this.state.kind === "external-active" &&
      this.state.domain === domain &&
      this.workbenchId === targetWorkbenchId
    ) {
      return {
        generation: this.state.generation,
        workbenchId: this.workbenchId,
        domain,
        leaseId: this.state.leaseId,
      };
    }

    if (this.state.kind !== "idle") {
      if (this.state.kind === "retiring" && this.state.confirmationPending) {
        this.state = { ...this.state, nextDomain: domain };
        return null;
      }
      if (this.desiredDomain !== domain || this.desiredWorkbenchId !== targetWorkbenchId) {
        this.desiredDomain = domain;
        this.desiredWorkbenchId = targetWorkbenchId;
        this.domainSwitchEpoch += 1;
      }
      const myEpoch = this.domainSwitchEpoch;
      await this.retireCurrentDomain(`external-lease-handoff:${domain}`, domain, targetWorkbenchId);
      if (this.domainSwitchEpoch !== myEpoch) {
        return null;
      }
      if (this.state.kind === "retiring" || this.activeDeviceCount > 0) {
        return null;
      }
      if (this.getCircuitState().kind !== "open") {
        return null;
      }
    }

    if (this.activeDeviceCount > 0) {
      return null;
    }

    this.workbenchId = targetWorkbenchId;
    this.desiredWorkbenchId = targetWorkbenchId;
    this.desiredDomain = domain;

    const generation = this.allocateGeneration(domain, "external-worker", targetWorkbenchId);
    const leaseId = `lease-${++this.nextLeaseSeq}`;
    const abortController = new AbortController();
    this.activeDeviceCount += 1;
    this.peakActiveDevices = Math.max(this.peakActiveDevices, this.activeDeviceCount);
    const record = this.generationRecords.get(generation);
    if (record) {
      record.state = "ready";
      record.readyAtMs = this.now();
    }
    this.state = {
      kind: "external-active",
      generation,
      domain,
      leaseId,
      abortController,
    };
    this.emit();
    return {
      generation,
      workbenchId: targetWorkbenchId,
      domain,
      leaseId,
    };
  }

  confirmDomainRetirement(generation: number): boolean {
    if (this.state.kind === "retiring" && this.state.generation === generation) {
      this.finalizeRetiredGeneration(
        generation,
        this.state.domain,
        this.state.session,
        this.state.ownerKind,
        "confirmed-retirement",
      );
      return true;
    }
    if (this.state.kind === "external-active" && this.state.generation === generation) {
      this.state.abortController.abort("external-retirement");
      this.finalizeRetiredGeneration(
        generation,
        this.state.domain,
        null,
        "external-worker",
        "confirmed-retirement",
      );
      return true;
    }
    return false;
  }

  confirmExternalDomainRetirement(generation: number): boolean {
    return this.confirmDomainRetirement(generation);
  }

  reportDeviceLoss(generation: number, reason: string): boolean {
    if (!this.isGenerationActiveOrRetiring(generation)) {
      return false;
    }
    const normalized = reason.startsWith("webgpu-") ? reason : `webgpu-device-lost: ${reason}`;
    this.tripCircuitBreaker(generation, normalized, true);
    return true;
  }

  reportExternalDomainDeviceLoss(generation: number, reason: string): boolean {
    return this.reportDeviceLoss(generation, reason);
  }

  private isGenerationActiveOrRetiring(generation: number): boolean {
    if (
      this.state.kind === "ready" ||
      this.state.kind === "initializing" ||
      this.state.kind === "external-active" ||
      this.state.kind === "retiring"
    ) {
      return this.state.generation === generation;
    }
    return false;
  }

  private isInitializingGeneration(generation: number): boolean {
    return this.state.kind === "initializing" && this.state.generation === generation;
  }

  private async runDomainRetirementHandlers(
    domain: WorkbenchGpuDomain,
    generation: number,
    reason: string,
  ): Promise<boolean> {
    const handlers = [...(this.retirementHandlers.get(domain) ?? [])];
    if (handlers.length === 0) return true;
    const context: WorkbenchGpuDomainRetirementContext = {
      generation,
      workbenchId: this.workbenchId,
      domain,
      reason,
    };
    const outcomes = await Promise.allSettled(handlers.map((handler) => handler(context)));
    for (const outcome of outcomes) {
      if (outcome.status === "rejected" || outcome.value === false) {
        return false;
      }
    }
    return true;
  }

  private finalizeRetiredGeneration(
    generation: number,
    domain: WorkbenchGpuDomain,
    session: WorkbenchGpuReadySession | null,
    ownerKind: WorkbenchGpuOwnerKind,
    reason: string,
  ): void {
    this.clearGenerationAllocations(generation, domain);
    const record = this.generationRecords.get(generation);
    const wasAlreadyDestroyed = record?.state === "destroyed";

    if (session && !wasAlreadyDestroyed) {
      this.destroySessionResources(session);
      if (this.activeDeviceCount > 0) {
        this.activeDeviceCount -= 1;
      }
    } else if (ownerKind === "external-worker" && !wasAlreadyDestroyed) {
      if (this.activeDeviceCount > 0) {
        this.activeDeviceCount -= 1;
      }
    }

    if (record) {
      record.state = "destroyed";
      record.destroyedAtMs = record.destroyedAtMs ?? this.now();
      record.reason = record.reason ?? reason;
      record.allocatedBytes = 0;
      record.retiredBytes = 0;
    }

    if (
      (this.state.kind === "retiring" || this.state.kind === "external-active") &&
      this.state.generation === generation
    ) {
      this.workbenchId = this.desiredWorkbenchId;
      this.state = { kind: "idle", generation };
      if (this.activeBackend === "webgpu") {
        this.activeBackend = "legacy-canvas2d";
      }
    }
    this.syncGenerationByteLedger();
    this.emit();
  }

  private retireCurrentDomain(
    reason: string,
    nextDomain: WorkbenchGpuDomain | null,
    nextWorkbenchId: string,
  ): Promise<void> {
    if (this.state.kind === "retiring") {
      this.state = { ...this.state, nextDomain };
      return this.state.confirmationPending ? Promise.resolve() : this.state.promise;
    }

    if (this.state.kind === "ready") {
      const prev = this.state;
      prev.abortController.abort(reason);
      const record = this.generationRecords.get(prev.generation);
      if (record) {
        record.state = "retiring";
        record.retiringAtMs = this.now();
        record.reason = reason;
      }
      let resolvePromise!: () => void;
      const promise = new Promise<void>((resolve) => {
        resolvePromise = resolve;
      });
      this.state = {
        kind: "retiring",
        generation: prev.generation,
        domain: prev.domain,
        ownerKind: "main-thread",
        nextDomain,
        confirmationPending: false,
        session: prev.session,
        promise,
      };
      this.emit();

      void this.runDomainRetirementHandlers(prev.domain, prev.generation, reason)
        .then((confirmed) => {
          if (this.state.kind !== "retiring" || this.state.generation !== prev.generation) {
            return;
          }
          if (!confirmed) {
            this.state = { ...this.state, confirmationPending: true };
            this.emit();
            return;
          }
          this.desiredWorkbenchId = nextWorkbenchId;
          this.finalizeRetiredGeneration(
            prev.generation,
            prev.domain,
            prev.session,
            "main-thread",
            reason,
          );
        })
        .finally(() => {
          resolvePromise();
        });
      return promise;
    }

    if (this.state.kind === "initializing") {
      const prev = this.state;
      prev.abortController.abort(reason);
      const record = this.generationRecords.get(prev.generation);
      if (record) {
        record.state = "retiring";
        record.retiringAtMs = this.now();
        record.reason = reason;
      }
      let resolvePromise!: () => void;
      const promise = new Promise<void>((resolve) => {
        resolvePromise = resolve;
      });
      this.state = {
        kind: "retiring",
        generation: prev.generation,
        domain: prev.domain,
        ownerKind: "main-thread",
        nextDomain,
        confirmationPending: false,
        session: null,
        promise,
      };
      this.emit();

      void prev.settledPromise
        .then(() => this.runDomainRetirementHandlers(prev.domain, prev.generation, reason))
        .then((confirmed) => {
          if (this.state.kind !== "retiring" || this.state.generation !== prev.generation) {
            return;
          }
          if (!confirmed) {
            this.state = { ...this.state, confirmationPending: true };
            this.emit();
            return;
          }
          this.desiredWorkbenchId = nextWorkbenchId;
          this.finalizeRetiredGeneration(prev.generation, prev.domain, null, "main-thread", reason);
        })
        .finally(() => {
          resolvePromise();
        });
      return promise;
    }

    if (this.state.kind === "external-active") {
      const prev = this.state;
      prev.abortController.abort(reason);
      const record = this.generationRecords.get(prev.generation);
      if (record) {
        record.state = "retiring";
        record.retiringAtMs = this.now();
        record.reason = reason;
      }
      const promise = Promise.resolve();
      this.state = {
        kind: "retiring",
        generation: prev.generation,
        domain: prev.domain,
        ownerKind: "external-worker",
        nextDomain,
        confirmationPending: true,
        session: null,
        promise,
      };
      this.emit();
      void this.runDomainRetirementHandlers(prev.domain, prev.generation, reason);
      return promise;
    }

    return Promise.resolve();
  }

  private async initDevice(
    gpu: WorkbenchGpuNavigatorLike,
    generation: number,
    domain: WorkbenchGpuDomain,
    workbenchId: string,
    abortController: AbortController,
    markSettled: () => void,
  ): Promise<WorkbenchGpuReadySession | null> {
    try {
      const adapter = await gpu.requestAdapter({ powerPreference: "high-performance" });
      if (!this.isInitializingGeneration(generation) || abortController.signal.aborted) {
        const record = this.generationRecords.get(generation);
        if (record && record.state !== "destroyed") {
          record.state = "destroyed";
          record.destroyedAtMs = this.now();
          record.reason = record.reason ?? "superseded-during-init";
        }
        return null;
      }

      if (!adapter) {
        const record = this.generationRecords.get(generation);
        if (record) {
          record.state = "failed";
          record.reason = "webgpu-adapter-unavailable";
        }
        this.state = {
          kind: "unavailable",
          generation,
          reason: "webgpu-adapter-unavailable",
        };
        this.emit();
        return null;
      }

      const adapterInfo = extractAdapterInfo(adapter);
      if (isSoftwareAdapter(adapterInfo)) {
        const record = this.generationRecords.get(generation);
        if (record) {
          record.state = "rejected";
          record.reason = "webgpu-software-adapter";
        }
        this.state = {
          kind: "unavailable",
          generation,
          reason: "webgpu-software-adapter",
        };
        this.emit();
        return null;
      }

      const requiredFeatures = negotiateRequiredFeatures(adapter);
      const requiredLimits = negotiateRequiredLimits(adapter);
      const deviceDescriptor: GPUDeviceDescriptor = requiredLimits
        ? { requiredFeatures, requiredLimits }
        : { requiredFeatures };
      const device = await adapter.requestDevice(deviceDescriptor);

      if (!this.isInitializingGeneration(generation) || abortController.signal.aborted) {
        device.destroy();
        const record = this.generationRecords.get(generation);
        if (record) {
          record.state = "destroyed";
          record.destroyedAtMs = this.now();
          record.reason = record.reason ?? "superseded-during-init";
        }
        return null;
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

      const session: WorkbenchGpuReadySession = {
        generation,
        workbenchId,
        domain,
        root,
        device,
        adapterInfo,
        hasTimestampQuery,
        hasCoreFeaturesAndLimits,
        negotiatedFeatures: [...requiredFeatures],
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
      this.activeDeviceCount += 1;
      this.peakActiveDevices = Math.max(this.peakActiveDevices, this.activeDeviceCount);
      const record = this.generationRecords.get(generation);
      if (record) {
        record.state = "ready";
        record.readyAtMs = this.now();
      }
      this.state = { kind: "ready", generation, domain, session, abortController };
      this.activeBackend = "webgpu";
      this.emit();
      return session;
    } catch (error) {
      if (this.isInitializingGeneration(generation) && !abortController.signal.aborted) {
        const msg = error instanceof Error ? error.message : String(error);
        const record = this.generationRecords.get(generation);
        if (record) {
          record.state = "failed";
          record.reason = `webgpu-init-failed: ${msg}`;
        }
        this.state = {
          kind: "cooldown",
          generation,
          reason: `webgpu-init-failed: ${msg}`,
          retryAtMs: this.now() + this.cooldownMs,
        };
        this.emit();
      } else {
        const record = this.generationRecords.get(generation);
        if (record && record.state !== "destroyed") {
          record.state = "destroyed";
          record.destroyedAtMs = this.now();
          record.reason = record.reason ?? "superseded-during-init";
        }
      }
      return null;
    } finally {
      markSettled();
    }
  }

  private destroySessionResources(session: WorkbenchGpuReadySession): void {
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

  private tripCircuitBreaker(generation: number, reason: string, destroyDevice: boolean): void {
    const prev = this.state;
    if (prev.kind === "ready" || prev.kind === "initializing" || prev.kind === "external-active") {
      prev.abortController.abort(reason);
    }

    const hadLiveMainDevice =
      prev.kind === "ready" || (prev.kind === "retiring" && prev.session !== null);
    const hadLiveExternalDevice =
      prev.kind === "external-active" ||
      (prev.kind === "retiring" && prev.ownerKind === "external-worker");

    const record = this.generationRecords.get(generation);
    if (record && record.state !== "destroyed") {
      record.state = "destroyed";
      record.destroyedAtMs = this.now();
      record.reason = reason;
      record.allocatedBytes = 0;
      record.retiredBytes = 0;
    }

    this.lastGeneration = Math.max(this.lastGeneration, generation) + 1;
    const nextGen = this.lastGeneration;
    this.state = {
      kind: "cooldown",
      generation: nextGen,
      reason,
      retryAtMs: this.now() + this.cooldownMs,
    };

    for (const [id, tracked] of this.allocations) {
      if (tracked.allocation.kind === "point-cloud" && tracked.generation === null) continue;
      this.allocations.delete(id);
      this.bufferBytes -= tracked.allocation.bytes;
    }
    this.bufferBudgetHandle?.syncBytes(this.bufferBytes);
    this.clearAtlasBudget();
    if (this.activeBackend === "webgpu") {
      this.activeBackend = "legacy-canvas2d";
    }

    if (hadLiveMainDevice) {
      const session =
        prev.kind === "ready" ? prev.session : prev.kind === "retiring" ? prev.session : null;
      if (destroyDevice && session) {
        this.destroySessionResources(session);
      }
      if (this.activeDeviceCount > 0) {
        this.activeDeviceCount -= 1;
      }
    } else if (hadLiveExternalDevice) {
      if (this.activeDeviceCount > 0) {
        this.activeDeviceCount -= 1;
      }
    }

    this.syncGenerationByteLedger();
    this.emit();
  }

  simulateDeviceLossForTesting(reason = "simulated-device-loss"): void {
    const targetGen = this.getActiveGeneration() ?? this.state.generation;
    this.tripCircuitBreaker(targetGen, `webgpu-device-lost: ${reason}`, true);
  }

  dispose(): void {
    const prev = this.state;
    if (prev.kind === "ready" || prev.kind === "initializing" || prev.kind === "external-active") {
      prev.abortController.abort("runtime-disposed");
    }
    const prevGen = prev.generation;
    this.lastGeneration = Math.max(this.lastGeneration, prevGen) + 1;
    this.state = { kind: "idle", generation: this.lastGeneration };
    this.desiredDomain = null;
    this.allocations.clear();
    this.bufferBytes = 0;
    this.clearAtlasBudget();
    this.ingestedVideoFrames = 0;
    this.closedVideoFrames = 0;
    this.externalImportFailures = 0;
    this.lastPickLatencyMs = null;
    this.lastCuboidFitMs = null;
    this.activeBackend = "legacy-canvas2d";
    this.bufferBudgetHandle?.dispose();
    this.bufferBudgetHandle = null;
    this.atlasBudgetHandle?.dispose();
    this.atlasBudgetHandle = null;

    if (prev.kind === "ready") {
      this.destroySessionResources(prev.session);
      const record = this.generationRecords.get(prev.generation);
      if (record) {
        record.state = "destroyed";
        record.destroyedAtMs = this.now();
        record.reason = "runtime-disposed";
        record.allocatedBytes = 0;
        record.retiredBytes = 0;
      }
    } else if (prev.kind === "retiring" && prev.session) {
      this.destroySessionResources(prev.session);
    }

    this.activeDeviceCount = 0;
    this.retirementHandlers.forEach((set) => set.clear());
    this.emit();
  }
}

let sharedRuntime: WorkbenchGpuRuntime | null = null;

function bindDiagnosticsProbe(runtime: WorkbenchGpuRuntime): void {
  if (!GPU_DIAGNOSTICS_ENABLED || typeof window === "undefined") return;
  window.__workbenchGpuDiagnostics = {
    getStatus: () => runtime.getStatus(),
    getHandoffTelemetry: () => runtime.getHandoffTelemetry(),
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
