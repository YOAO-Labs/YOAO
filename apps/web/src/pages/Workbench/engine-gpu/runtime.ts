import {
  getWorkbenchMediaBudget,
  registerExternalMediaCache,
  type ExternalMediaCacheHandle,
} from "../stage/shared/workbenchMediaBudget";
import type { RasterResourceCoordinator } from "../stage/shared/rasterResourceCoordinator";
import {
  destroyGpuSessionResources,
  GpuDeviceSessionCore,
  type GpuAtlasRegistrationHandle,
  type GpuBufferAllocation,
  type GpuBufferRegistrationHandle,
  type GpuCoreReadySession,
  type GpuDeviceNavigatorLike,
  type GpuSessionResourceHost,
} from "./gpuDeviceSessionCore";
import { readUnifiedWebGpuExperiment } from "./unifiedGpuExperiment";
import {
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
const MAX_GENERATION_HISTORY = 64;

const GPU_DIAGNOSTICS_ENABLED =
  typeof import.meta !== "undefined" &&
  Boolean(import.meta.env?.DEV || import.meta.env?.MODE === "e2e");

export interface WorkbenchGpuReadySession extends GpuCoreReadySession {
  readonly workbenchId: string;
  readonly domain: WorkbenchGpuDomain;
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
      readonly leaseId?: string;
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

export type WorkbenchGpuNavigatorLike = GpuDeviceNavigatorLike;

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

export class WorkbenchGpuRuntime implements GpuSessionResourceHost {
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
  private readonly core: GpuDeviceSessionCore;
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

  private bufferBudgetHandle: ExternalMediaCacheHandle | null = null;
  private atlasBudgetHandle: ExternalMediaCacheHandle | null = null;

  constructor(options?: WorkbenchGpuRuntimeOptions) {
    this.now = options?.now ?? (() => performance.now());
    this.cooldownMs = options?.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    this.coordinator = options?.coordinator ?? getWorkbenchMediaBudget();
    this.workbenchId = options?.workbenchId ?? DEFAULT_WORKBENCH_ID;
    this.desiredWorkbenchId = this.workbenchId;
    this.core = new GpuDeviceSessionCore({
      gpu: options?.gpu,
      onBufferBytesChange: (bytes) => {
        this.bufferBudgetHandle?.syncBytes(bytes);
      },
      onAtlasBytesChange: (bytes) => {
        this.atlasBudgetHandle?.syncBytes(bytes);
      },
      onLedgerChange: () => {
        this.syncGenerationByteLedger();
      },
      onBackendChange: () => {
        this.emit();
      },
    });
  }

  private getGpuNavigator(): WorkbenchGpuNavigatorLike | null {
    return this.core.getGpuNavigator();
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
        evictableBytes: () => this.core.allocatedAtlasBytes,
        evict: (targetBytes) => this.core.evictAtlases(targetBytes),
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

  isDomainExternallyOwned(domain?: WorkbenchGpuDomain): boolean {
    if (this.state.kind === "external-active") {
      return domain === undefined || this.state.domain === domain;
    }
    if (
      this.state.kind === "retiring" &&
      this.state.ownerKind === "external-worker" &&
      this.state.confirmationPending
    ) {
      return domain === undefined || this.state.domain === domain;
    }
    return false;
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

  registerTileAtlas(
    evict: (targetBytes: number) => number,
    domain?: WorkbenchGpuDomain | null,
    generation?: number | null,
  ): GpuAtlasRegistrationHandle {
    this.ensureBudgetHandles();
    const resolvedDomain = domain !== undefined ? domain : this.getActiveDomain();
    const resolvedGeneration = generation !== undefined ? generation : this.getActiveGeneration();
    return this.core.registerTileAtlas(evict, resolvedDomain, resolvedGeneration);
  }

  private clearAtlasBudget(): void {
    this.core.clearAtlasBudget();
  }

  private emit(): void {
    this.listeners.forEach((fn) => fn());
  }

  registerBuffers(
    owner: "media" | "point-cloud" = "media",
    domain?: WorkbenchGpuDomain,
    generation?: number | null,
  ): GpuBufferRegistrationHandle {
    this.ensureBudgetHandles();
    const resolvedDomain: WorkbenchGpuDomain =
      domain ?? this.getActiveDomain() ?? (owner === "point-cloud" ? "3d-multimodal" : "2d-media");
    const resolvedGeneration =
      generation !== undefined
        ? generation
        : this.state.kind === "ready" || this.state.kind === "external-active"
          ? this.state.generation
          : null;
    const handle = this.core.registerBuffers(owner, resolvedDomain, resolvedGeneration);
    return {
      sync: (allocation: GpuBufferAllocation) => handle.sync(allocation),
      dispose: () => handle.dispose(),
    };
  }

  private computeRetiredDomainBufferBytes(): number {
    return this.core.computeRetiredDomainBufferBytes(
      this.getActiveDomain(),
      this.getActiveGeneration(),
    );
  }

  private syncGenerationByteLedger(): void {
    const activeGen = this.getActiveGeneration();
    const totals = this.core.collectGenerationByteTotals(activeGen);
    for (const record of this.generationRecords.values()) {
      const entry = totals.get(record.generation);
      record.allocatedBytes = entry?.allocatedBytes ?? 0;
      record.retiredBytes = entry?.retiredBytes ?? 0;
    }
  }

  private clearGenerationAllocations(generation: number, domain: WorkbenchGpuDomain): void {
    this.core.clearGenerationAllocations(generation, domain);
  }

  recordCuboidFitTelemetry(latencyMs: number): void {
    this.core.recordCuboidFitTelemetry(latencyMs);
  }

  recordPickTelemetry(latencyMs: number): void {
    this.core.recordPickTelemetry(latencyMs);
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
    this.core.recordFrameTelemetry(metrics);
  }

  recordVideoExternalTelemetry(delta: {
    ingested?: number;
    closed?: number;
    failures?: number;
  }): void {
    this.core.recordVideoExternalTelemetry(delta);
  }

  setFallbackBackend(backend: WorkbenchGpuBackendKind): void {
    this.core.setActiveBackend(backend, true);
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
    const activeDomain = this.getActiveDomain();
    const activeGeneration = this.getActiveGeneration();
    const accounting = this.core.getAccountingSnapshot(activeDomain, activeGeneration);
    const activeBackend = this.core.getActiveBackend();
    const baseCommon = {
      workbenchId: this.workbenchId,
      activeDomain,
      activeGeneration,
      activeDeviceCount: this.activeDeviceCount,
      peakActiveDevices: this.peakActiveDevices,
      retiredDomainBufferBytes: accounting.retiredDomainBufferBytes,
      allocatedVramBytes: accounting.allocatedVramBytes,
      renderedFrames: accounting.renderedFrames,
      lastGpuPassMs: accounting.lastGpuPassMs,
      lastMainSubmitMs: accounting.lastMainSubmitMs,
      ingestedVideoFrames: accounting.ingestedVideoFrames,
      closedVideoFrames: accounting.closedVideoFrames,
      externalImportFailures: accounting.externalImportFailures,
      gpuVectorShapeCount: accounting.gpuVectorShapeCount,
      gpuMaskTileCount: accounting.gpuMaskTileCount,
      lastPickLatencyMs: accounting.lastPickLatencyMs,
      pointCloudVramBytes: accounting.pointCloudVramBytes,
      octreeActiveNodeCount: accounting.octreeActiveNodeCount,
      octreeActivePointCount: accounting.octreeActivePointCount,
      lastCuboidFitMs: accounting.lastCuboidFitMs,
    };

    if (this.state.kind === "ready") {
      const { adapterInfo, hasTimestampQuery } = this.state.session;
      return {
        ...baseCommon,
        requested,
        active: requested && activeBackend === "webgpu",
        backend: requested ? activeBackend : "legacy-canvas2d",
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
      backend: requested ? activeBackend : "legacy-canvas2d",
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

    if (this.state.kind !== "idle") {
      if (this.state.kind === "retiring" && this.state.confirmationPending) {
        this.state = { ...this.state, nextDomain: domain };
        return null;
      }
      if (
        this.desiredDomain !== domain ||
        this.desiredWorkbenchId !== targetWorkbenchId ||
        this.state.kind === "external-active"
      ) {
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

  beginExternalDomainRetirement(
    generation: number,
    leaseId: string,
    reason = "external-retirement",
  ): boolean {
    if (
      this.state.kind !== "external-active" ||
      this.state.generation !== generation ||
      this.state.leaseId !== leaseId
    ) {
      return false;
    }
    const prev = this.state;
    prev.abortController.abort(reason);
    const record = this.generationRecords.get(prev.generation);
    if (record) {
      record.state = "retiring";
      record.retiringAtMs = this.now();
      record.reason = reason;
    }
    this.state = {
      kind: "retiring",
      generation: prev.generation,
      domain: prev.domain,
      ownerKind: "external-worker",
      leaseId: prev.leaseId,
      nextDomain: null,
      confirmationPending: true,
      session: null,
      promise: Promise.resolve(),
    };
    this.emit();
    return true;
  }

  confirmDomainRetirement(generation: number, leaseId?: string): boolean {
    if (this.state.kind === "retiring" && this.state.generation === generation) {
      if (leaseId !== undefined && this.state.leaseId !== leaseId) {
        return false;
      }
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
      if (leaseId !== undefined && this.state.leaseId !== leaseId) {
        return false;
      }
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

  confirmExternalDomainRetirement(generation: number, leaseId?: string): boolean {
    return this.confirmDomainRetirement(generation, leaseId);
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
      if (this.core.getActiveBackend() === "webgpu") {
        this.core.setActiveBackend("legacy-canvas2d", false);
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
        leaseId: prev.leaseId,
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
      const result = await this.core.requestReadySession({
        generation,
        gpu,
        signal: abortController.signal,
        isStillCurrent: () => this.isInitializingGeneration(generation),
        onDeviceLost: (formattedReason) => {
          if (this.state.kind === "ready" && this.state.generation === generation) {
            this.tripCircuitBreaker(generation, formattedReason, false);
          }
        },
        onUncapturedError: (formattedReason) => {
          if (this.state.kind === "ready" && this.state.generation === generation) {
            this.tripCircuitBreaker(generation, formattedReason, true);
          }
        },
      });

      if (result.kind === "aborted") {
        const record = this.generationRecords.get(generation);
        if (record && record.state !== "destroyed") {
          record.state = "destroyed";
          record.destroyedAtMs = this.now();
          record.reason = record.reason ?? "superseded-during-init";
        }
        return null;
      }

      if (result.kind === "unavailable") {
        const record = this.generationRecords.get(generation);
        if (record) {
          record.state = result.rejectedSoftwareAdapter ? "rejected" : "failed";
          record.reason = result.reason;
        }
        this.state = {
          kind: "unavailable",
          generation,
          reason: result.reason,
        };
        this.emit();
        return null;
      }

      if (result.kind === "failed") {
        const record = this.generationRecords.get(generation);
        if (record) {
          record.state = "failed";
          record.reason = result.reason;
        }
        this.state = {
          kind: "cooldown",
          generation,
          reason: result.reason,
          retryAtMs: this.now() + this.cooldownMs,
        };
        this.emit();
        return null;
      }

      const session: WorkbenchGpuReadySession = {
        ...result.session,
        workbenchId,
        domain,
      };

      this.ensureBudgetHandles();
      this.activeDeviceCount += 1;
      this.peakActiveDevices = Math.max(this.peakActiveDevices, this.activeDeviceCount);
      const record = this.generationRecords.get(generation);
      if (record) {
        record.state = "ready";
        record.readyAtMs = this.now();
      }
      this.state = { kind: "ready", generation, domain, session, abortController };
      this.core.setActiveBackend("webgpu", false);
      this.emit();
      return session;
    } finally {
      markSettled();
    }
  }

  private destroySessionResources(session: WorkbenchGpuReadySession): void {
    destroyGpuSessionResources(session);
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

    this.core.clearAllNonDetachedAllocations();
    this.clearAtlasBudget();
    if (this.core.getActiveBackend() === "webgpu") {
      this.core.setActiveBackend("legacy-canvas2d", false);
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
    this.core.clearAllAllocations();
    this.clearAtlasBudget();
    this.core.resetTelemetry();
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
