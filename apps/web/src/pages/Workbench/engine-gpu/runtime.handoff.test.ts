import { afterEach, describe, expect, it, vi } from "vitest";
import { createWorkbenchMediaBudget } from "../stage/shared/workbenchMediaBudget";
import { WorkbenchGpuRuntime, type WorkbenchGpuNavigatorLike } from "./runtime";

interface ControlledDeviceHandle {
  readonly device: GPUDevice;
  readonly destroyMock: ReturnType<typeof vi.fn>;
  readonly triggerLost: (reason?: string, message?: string) => void;
  readonly triggerUncapturedError: (message: string) => void;
}

function createControlledDevice(features: readonly string[]): ControlledDeviceHandle {
  let resolveLost!: (info: GPUDeviceLostInfo) => void;
  const uncapturedListeners = new Set<(event: GPUUncapturedErrorEvent) => void>();
  const destroyMock = vi.fn();
  const device = {
    features: new Set(features),
    limits: {
      maxTextureDimension2D: 16_384,
      maxTextureArrayLayers: 256,
      maxStorageBufferBindingSize: 512 * 1024 * 1024,
      maxBufferSize: 1024 * 1024 * 1024,
    },
    lost: new Promise<GPUDeviceLostInfo>((resolve) => {
      resolveLost = resolve;
    }),
    addEventListener: vi.fn((type: string, listener: EventListenerOrEventListenerObject) => {
      if (type === "uncapturederror" && typeof listener === "function") {
        uncapturedListeners.add(listener as (event: GPUUncapturedErrorEvent) => void);
      }
    }),
    removeEventListener: vi.fn((type: string, listener: EventListenerOrEventListenerObject) => {
      if (type === "uncapturederror" && typeof listener === "function") {
        uncapturedListeners.delete(listener as (event: GPUUncapturedErrorEvent) => void);
      }
    }),
    destroy: destroyMock,
    createTexture: vi.fn(() => ({ createView: vi.fn(() => ({})), destroy: vi.fn() })),
    queue: {
      copyExternalImageToTexture: vi.fn(),
      writeBuffer: vi.fn(),
      submit: vi.fn(),
      onSubmittedWorkDone: vi.fn(async () => undefined),
    },
  } as unknown as GPUDevice;
  return {
    device,
    destroyMock,
    triggerLost: (reason = "unknown", message = "Simulated loss") => {
      resolveLost({ reason, message } as GPUDeviceLostInfo);
    },
    triggerUncapturedError: (message: string) => {
      const event = { error: { message } } as unknown as GPUUncapturedErrorEvent;
      for (const listener of [...uncapturedListeners]) listener(event);
    },
  };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("WorkbenchGpuRuntime dual-domain handoff and negotiation", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("negotiates Three.js core features and adapter-capped limits", async () => {
    const coordinator = createWorkbenchMediaBudget({ deviceMemory: 8 });
    const supportedFeatures = [
      "core-features-and-limits",
      "float32-filterable",
      "depth32float-stencil8",
      "depth-clip-control",
      "timestamp-query",
    ];
    const requestedDescriptors: GPUDeviceDescriptor[] = [];
    const deviceHandle = createControlledDevice(supportedFeatures);
    const adapter = {
      info: {
        vendor: "nvidia",
        architecture: "ampere",
        device: "rtx-3090",
        description: "NVIDIA RTX 3090",
        isFallbackAdapter: false,
      },
      features: new Set(supportedFeatures),
      limits: {
        maxBufferSize: 2 * 1024 * 1024 * 1024,
        maxStorageBufferBindingSize: 768 * 1024 * 1024,
        maxTextureDimension2D: 32_768,
        maxTextureArrayLayers: 2048,
        maxComputeWorkgroupsPerDimension: 65_535,
      },
      requestDevice: vi.fn(async (descriptor?: GPUDeviceDescriptor) => {
        requestedDescriptors.push(descriptor ?? {});
        return deviceHandle.device;
      }),
    } as unknown as GPUAdapter;
    const gpu: WorkbenchGpuNavigatorLike = {
      requestAdapter: vi.fn(async () => adapter),
      getPreferredCanvasFormat: () => "rgba8unorm",
    };

    const runtime = new WorkbenchGpuRuntime({ coordinator, gpu, workbenchId: "wb-1" });
    const session = await runtime.acquireSession({ domain: "3d-multimodal" });

    expect(session).not.toBeNull();
    expect(session?.workbenchId).toBe("wb-1");
    expect(session?.domain).toBe("3d-multimodal");
    expect(session?.hasCoreFeaturesAndLimits).toBe(true);
    expect(session?.hasTimestampQuery).toBe(true);
    expect(requestedDescriptors).toHaveLength(1);
    expect(requestedDescriptors[0]?.requiredFeatures).toEqual(supportedFeatures);
    expect(requestedDescriptors[0]?.requiredLimits).toEqual({
      maxBufferSize: 1024 * 1024 * 1024,
      maxStorageBufferBindingSize: 768 * 1024 * 1024,
      maxTextureDimension2D: 16_384,
      maxTextureArrayLayers: 256,
      maxComputeWorkgroupsPerDimension: 65_535,
    });

    runtime.dispose();
    coordinator.dispose();
  });

  it("clamps maxStorageBufferBindingSize to maxBufferSize when adapter buffer limit is smaller", async () => {
    const coordinator = createWorkbenchMediaBudget({ deviceMemory: 8 });
    const requestedDescriptors: GPUDeviceDescriptor[] = [];
    const deviceHandle = createControlledDevice(["core-features-and-limits"]);
    const adapter = {
      info: {
        vendor: "intel",
        architecture: "xe",
        device: "igpu",
        description: "Integrated GPU",
        isFallbackAdapter: false,
      },
      features: new Set(["core-features-and-limits"]),
      limits: {
        maxBufferSize: 256 * 1024 * 1024,
        maxStorageBufferBindingSize: 512 * 1024 * 1024,
      },
      requestDevice: vi.fn(async (descriptor?: GPUDeviceDescriptor) => {
        requestedDescriptors.push(descriptor ?? {});
        return deviceHandle.device;
      }),
    } as unknown as GPUAdapter;

    const runtime = new WorkbenchGpuRuntime({
      coordinator,
      gpu: { requestAdapter: vi.fn(async () => adapter) },
    });
    const session = await runtime.acquireSession({ domain: "3d-multimodal" });
    expect(session).not.toBeNull();
    expect(requestedDescriptors[0]?.requiredLimits).toEqual({
      maxBufferSize: 256 * 1024 * 1024,
      maxStorageBufferBindingSize: 256 * 1024 * 1024,
    });

    runtime.dispose();
    coordinator.dispose();
  });

  it("rejects software adapters before requestDevice into unified unavailable state", async () => {
    const coordinator = createWorkbenchMediaBudget({ deviceMemory: 8 });
    const requestDevice = vi.fn();
    const adapter = {
      info: {
        vendor: "google",
        architecture: "swiftshader",
        device: "swiftshader",
        description: "Google SwiftShader",
        isFallbackAdapter: true,
      },
      features: new Set(["core-features-and-limits"]),
      requestDevice,
    } as unknown as GPUAdapter;
    const runtime = new WorkbenchGpuRuntime({
      coordinator,
      gpu: { requestAdapter: vi.fn(async () => adapter) },
    });

    const session = await runtime.acquireSession({ domain: "3d-multimodal" });
    expect(session).toBeNull();
    expect(requestDevice).not.toHaveBeenCalled();
    expect(runtime.getCircuitState()).toEqual({
      kind: "unavailable",
      reason: "webgpu-software-adapter",
      retryAtMs: null,
      cooldownRemainingMs: 0,
    });
    expect(runtime.getStatus(true).fallbackReason).toBe("webgpu-software-adapter");
    expect(runtime.getHandoffTelemetry()).toMatchObject({
      activeDeviceCount: 0,
      peakActiveDevices: 0,
      generations: [
        expect.objectContaining({
          generation: 1,
          domain: "3d-multimodal",
          state: "rejected",
          reason: "webgpu-software-adapter",
        }),
      ],
    });

    runtime.dispose();
    coordinator.dispose();
  });

  it("coalesces rapid domain switches, keeps peakActiveDevices <= 1, and zeroes retired buffer ledger", async () => {
    const coordinator = createWorkbenchMediaBudget({ deviceMemory: 8 });
    const devices: ControlledDeviceHandle[] = [];
    const adapter = {
      info: {
        vendor: "nvidia",
        architecture: "ampere",
        device: "rtx-3090",
        description: "NVIDIA RTX 3090",
        isFallbackAdapter: false,
      },
      features: new Set(["core-features-and-limits", "timestamp-query"]),
      requestDevice: vi.fn(async () => {
        const created = createControlledDevice(["core-features-and-limits", "timestamp-query"]);
        devices.push(created);
        return created.device;
      }),
    } as unknown as GPUAdapter;

    const runtime = new WorkbenchGpuRuntime({
      coordinator,
      gpu: {
        requestAdapter: vi.fn(async () => adapter),
        getPreferredCanvasFormat: () => "rgba8unorm",
      },
      workbenchId: "wb-rapid",
    });

    const retirementGate = createDeferred<void>();
    const retiredEvents: Array<{ generation: number; domain: string }> = [];
    runtime.registerDomainRetirementHandler("2d-media", async (ctx) => {
      retiredEvents.push({ generation: ctx.generation, domain: ctx.domain });
      await retirementGate.promise;
    });

    const mediaSession = await runtime.acquireSession({ domain: "2d-media" });
    expect(mediaSession?.generation).toBe(1);
    const mediaBuf = runtime.registerBuffers("media", "2d-media", mediaSession!.generation);
    mediaBuf.sync({ kind: "media", bytes: 8 * 1024 * 1024 });
    const task = runtime.beginTask(mediaSession!.generation);
    expect(task).not.toBeNull();

    const pSwitchTo3d = runtime.acquireSession({ domain: "3d-multimodal" });
    expect(task!.signal.aborted).toBe(true);
    expect(runtime.beginTask(mediaSession!.generation)).toBeNull();
    const pSwitchBack2d = runtime.acquireSession({ domain: "2d-media" });
    const pSwitchFinal3d = runtime.acquireSession({ domain: "3d-multimodal" });
    const pSameFinal3d = runtime.acquireSession({ domain: "3d-multimodal" });

    expect(adapter.requestDevice).toHaveBeenCalledTimes(1);
    expect(runtime.getHandoffTelemetry().activeDeviceCount).toBe(1);

    retirementGate.resolve();
    const [r1, r2, r3, r4] = await Promise.all([
      pSwitchTo3d,
      pSwitchBack2d,
      pSwitchFinal3d,
      pSameFinal3d,
    ]);

    expect(r1).toBeNull();
    expect(r2).toBeNull();
    expect(r3).not.toBeNull();
    expect(r4).toBe(r3);
    expect(r3?.domain).toBe("3d-multimodal");
    expect(r3?.generation).toBe(2);
    expect(devices).toHaveLength(2);
    expect(devices[0]?.destroyMock).toHaveBeenCalledTimes(1);
    expect(retiredEvents).toEqual([{ generation: 1, domain: "2d-media" }]);

    const telemetry = runtime.getHandoffTelemetry();
    expect(telemetry.activeDomain).toBe("3d-multimodal");
    expect(telemetry.activeGeneration).toBe(2);
    expect(telemetry.activeDeviceCount).toBe(1);
    expect(telemetry.peakActiveDevices).toBe(1);
    expect(telemetry.retiredDomainBufferBytes).toBe(0);
    expect(runtime.getStatus(true).allocatedVramBytes).toBe(0);

    mediaBuf.sync({ kind: "media", bytes: 4 * 1024 * 1024 });
    expect(runtime.getStatus(true).allocatedVramBytes).toBe(0);
    task!.finish();

    runtime.dispose();
    expect(devices[1]?.destroyMock).toHaveBeenCalledTimes(1);
    expect(runtime.getHandoffTelemetry().activeDeviceCount).toBe(0);
    coordinator.dispose();
  });

  it("destroys a late-resolving GPUDevice when switched mid-init and keeps peakActiveDevices <= 1", async () => {
    const coordinator = createWorkbenchMediaBudget({ deviceMemory: 8 });
    const firstInitGate = createDeferred<GPUDevice>();
    const lateDevice = createControlledDevice(["core-features-and-limits"]);
    const finalDevice = createControlledDevice(["core-features-and-limits"]);
    let callIndex = 0;

    const adapter = {
      info: {
        vendor: "nvidia",
        architecture: "ampere",
        device: "rtx-3090",
        description: "NVIDIA RTX 3090",
        isFallbackAdapter: false,
      },
      features: new Set(["core-features-and-limits"]),
      requestDevice: vi.fn(async () => {
        callIndex += 1;
        if (callIndex === 1) return firstInitGate.promise;
        return finalDevice.device;
      }),
    } as unknown as GPUAdapter;

    const runtime = new WorkbenchGpuRuntime({
      coordinator,
      gpu: {
        requestAdapter: vi.fn(async () => adapter),
        getPreferredCanvasFormat: () => "rgba8unorm",
      },
    });

    const p2d = runtime.acquireSession({ domain: "2d-media" });
    await Promise.resolve();
    const p3d = runtime.acquireSession({ domain: "3d-multimodal" });

    expect(adapter.requestDevice).toHaveBeenCalledTimes(1);
    firstInitGate.resolve(lateDevice.device);

    const [s2d, s3d] = await Promise.all([p2d, p3d]);
    expect(s2d).toBeNull();
    expect(s3d).not.toBeNull();
    expect(s3d?.domain).toBe("3d-multimodal");
    expect(s3d?.device).toBe(finalDevice.device);
    expect(lateDevice.destroyMock).toHaveBeenCalledTimes(1);
    expect(finalDevice.destroyMock).not.toHaveBeenCalled();

    const telemetry = runtime.getHandoffTelemetry();
    expect(telemetry.activeDeviceCount).toBe(1);
    expect(telemetry.peakActiveDevices).toBe(1);
    expect(telemetry.generations[0]).toMatchObject({
      generation: 1,
      domain: "2d-media",
      state: "destroyed",
    });
    expect(telemetry.generations[1]).toMatchObject({
      generation: 2,
      domain: "3d-multimodal",
      state: "ready",
    });

    runtime.dispose();
    coordinator.dispose();
  });

  it("returns fallback without spawning a second device while retirement is unconfirmed", async () => {
    const coordinator = createWorkbenchMediaBudget({ deviceMemory: 8 });
    const devices: ControlledDeviceHandle[] = [];
    const adapter = {
      info: {
        vendor: "nvidia",
        architecture: "ampere",
        device: "rtx-3090",
        description: "NVIDIA RTX 3090",
        isFallbackAdapter: false,
      },
      features: new Set(["core-features-and-limits"]),
      requestDevice: vi.fn(async () => {
        const d = createControlledDevice(["core-features-and-limits"]);
        devices.push(d);
        return d.device;
      }),
    } as unknown as GPUAdapter;

    const runtime = new WorkbenchGpuRuntime({
      coordinator,
      gpu: {
        requestAdapter: vi.fn(async () => adapter),
        getPreferredCanvasFormat: () => "rgba8unorm",
      },
    });

    const workerLease = await runtime.acquireExternalDomainLease("2d-media");
    expect(workerLease).not.toBeNull();
    expect(runtime.getHandoffTelemetry()).toMatchObject({
      activeDomain: "2d-media",
      activeGeneration: 1,
      activeDeviceCount: 1,
      peakActiveDevices: 1,
    });

    const blocked3d = await runtime.acquireSession({ domain: "3d-multimodal" });
    expect(blocked3d).toBeNull();
    expect(adapter.requestDevice).not.toHaveBeenCalled();
    expect(runtime.getStatus(true).fallbackReason).toBe("webgpu-domain-retirement-pending");
    expect(runtime.getHandoffTelemetry()).toMatchObject({
      activeDeviceCount: 1,
      peakActiveDevices: 1,
      pendingDomain: "3d-multimodal",
    });

    expect(runtime.confirmExternalDomainRetirement(999)).toBe(false);
    expect(runtime.confirmExternalDomainRetirement(workerLease!.generation)).toBe(true);
    expect(runtime.getHandoffTelemetry().activeDeviceCount).toBe(0);

    const ready3d = await runtime.acquireSession({ domain: "3d-multimodal" });
    expect(ready3d).not.toBeNull();
    expect(ready3d?.generation).toBe(2);
    expect(runtime.getHandoffTelemetry()).toMatchObject({
      activeDomain: "3d-multimodal",
      activeGeneration: 2,
      activeDeviceCount: 1,
      peakActiveDevices: 1,
    });

    runtime.dispose();
    coordinator.dispose();
  });

  it("handles unconfirmed main-thread retirement hooks without creating a second device", async () => {
    const coordinator = createWorkbenchMediaBudget({ deviceMemory: 8 });
    const devices: ControlledDeviceHandle[] = [];
    const adapter = {
      info: {
        vendor: "nvidia",
        architecture: "ampere",
        device: "rtx-3090",
        description: "NVIDIA RTX 3090",
        isFallbackAdapter: false,
      },
      features: new Set(["core-features-and-limits"]),
      requestDevice: vi.fn(async () => {
        const d = createControlledDevice(["core-features-and-limits"]);
        devices.push(d);
        return d.device;
      }),
    } as unknown as GPUAdapter;

    const runtime = new WorkbenchGpuRuntime({
      coordinator,
      gpu: { requestAdapter: vi.fn(async () => adapter) },
    });

    runtime.registerDomainRetirementHandler("2d-media", () => false);
    const s2d = await runtime.acquireSession({ domain: "2d-media" });
    expect(s2d?.generation).toBe(1);

    const blocked = await runtime.acquireSession({ domain: "3d-multimodal" });
    expect(blocked).toBeNull();
    expect(adapter.requestDevice).toHaveBeenCalledTimes(1);
    expect(devices[0]?.destroyMock).not.toHaveBeenCalled();

    expect(runtime.confirmDomainRetirement(s2d!.generation)).toBe(true);
    expect(devices[0]?.destroyMock).toHaveBeenCalledTimes(1);

    const s3d = await runtime.acquireSession({ domain: "3d-multimodal" });
    expect(s3d?.generation).toBe(2);
    expect(runtime.getHandoffTelemetry().peakActiveDevices).toBe(1);

    runtime.dispose();
    coordinator.dispose();
  });

  it("ignores stale-generation errors, telemetry, and confirmations while enforcing cross-domain cooldown on device loss", async () => {
    let clockMs = 10_000;
    const coordinator = createWorkbenchMediaBudget({ deviceMemory: 8 });
    const devices: ControlledDeviceHandle[] = [];
    const adapter = {
      info: {
        vendor: "nvidia",
        architecture: "ampere",
        device: "rtx-3090",
        description: "NVIDIA RTX 3090",
        isFallbackAdapter: false,
      },
      features: new Set(["core-features-and-limits"]),
      requestDevice: vi.fn(async () => {
        const d = createControlledDevice(["core-features-and-limits"]);
        devices.push(d);
        return d.device;
      }),
    } as unknown as GPUAdapter;

    const runtime = new WorkbenchGpuRuntime({
      coordinator,
      now: () => clockMs,
      cooldownMs: 30_000,
      gpu: { requestAdapter: vi.fn(async () => adapter) },
    });

    const gen1 = await runtime.acquireSession({ domain: "2d-media" });
    expect(gen1?.generation).toBe(1);
    const gen2 = await runtime.acquireSession({ domain: "3d-multimodal" });
    expect(gen2?.generation).toBe(2);

    expect(runtime.reportDeviceLoss(gen1!.generation, "stale-loss")).toBe(false);
    expect(runtime.confirmDomainRetirement(gen1!.generation)).toBe(false);
    devices[0]?.triggerLost("unknown", "stale-lost");
    devices[0]?.triggerUncapturedError("stale-error");
    await Promise.resolve();
    runtime.recordFrameTelemetry({
      backend: "legacy-canvas2d",
      mainSubmitMs: 1,
      generation: gen1!.generation,
    });
    expect(runtime.getActiveSession()).toBe(gen2);
    expect(runtime.getStatus(true).renderedFrames).toBe(0);

    const buf3d = runtime.registerBuffers("media", "3d-multimodal", gen2!.generation);
    buf3d.sync({ kind: "media", bytes: 12 * 1024 * 1024 });
    devices[1]?.triggerLost("unknown", "driver-reset");
    await Promise.resolve();

    expect(runtime.getStatus(true).allocatedVramBytes).toBe(0);
    expect(runtime.getCircuitState().kind).toBe("cooldown");
    expect(await runtime.acquireSession({ domain: "2d-media" })).toBeNull();
    expect(await runtime.acquireSession({ domain: "3d-multimodal" })).toBeNull();

    clockMs += 31_000;
    const recovered = await runtime.acquireSession({ domain: "2d-media" });
    expect(recovered).not.toBeNull();
    expect(recovered!.generation).toBeGreaterThan(gen2!.generation);
    expect(runtime.getHandoffTelemetry().peakActiveDevices).toBe(1);

    runtime.dispose();
    coordinator.dispose();
  });

  it("forbids same-domain external lease reuse during active or retiring worker handoff and validates leaseId on confirmation", async () => {
    const coordinator = createWorkbenchMediaBudget({ deviceMemory: 8 });
    const runtime = new WorkbenchGpuRuntime({ coordinator, workbenchId: "wb-same-domain" });

    const leaseA = await runtime.acquireExternalDomainLease("2d-media");
    expect(leaseA).not.toBeNull();
    expect(runtime.getHandoffTelemetry()).toMatchObject({
      activeDomain: "2d-media",
      activeGeneration: leaseA!.generation,
      activeDeviceCount: 1,
      peakActiveDevices: 1,
    });

    const retirementCalls: Array<{ generation: number; reason: string }> = [];
    runtime.registerDomainRetirementHandler("2d-media", (ctx) => {
      retirementCalls.push({ generation: ctx.generation, reason: ctx.reason });
      return false;
    });

    const blockedWhileActive = await runtime.acquireExternalDomainLease("2d-media");
    expect(blockedWhileActive).toBeNull();
    expect(retirementCalls).toHaveLength(1);
    expect(runtime.getHandoffTelemetry()).toMatchObject({
      activeDeviceCount: 1,
      peakActiveDevices: 1,
      pendingDomain: "2d-media",
    });

    expect(runtime.confirmExternalDomainRetirement(leaseA!.generation, "wrong-lease-id")).toBe(
      false,
    );
    expect(runtime.getHandoffTelemetry().activeDeviceCount).toBe(1);

    expect(runtime.confirmExternalDomainRetirement(leaseA!.generation, leaseA!.leaseId)).toBe(true);
    expect(runtime.getHandoffTelemetry().activeDeviceCount).toBe(0);

    const leaseB = await runtime.acquireExternalDomainLease("2d-media");
    expect(leaseB).not.toBeNull();
    expect(leaseB!.generation).toBeGreaterThan(leaseA!.generation);
    expect(leaseB!.leaseId).not.toBe(leaseA!.leaseId);

    expect(runtime.confirmExternalDomainRetirement(leaseA!.generation, leaseA!.leaseId)).toBe(
      false,
    );
    expect(runtime.confirmExternalDomainRetirement(leaseB!.generation, leaseA!.leaseId)).toBe(
      false,
    );
    expect(runtime.getHandoffTelemetry()).toMatchObject({
      activeDomain: "2d-media",
      activeGeneration: leaseB!.generation,
      activeDeviceCount: 1,
      peakActiveDevices: 1,
    });

    expect(runtime.beginExternalDomainRetirement(leaseB!.generation, "wrong-lease-id")).toBe(false);
    expect(runtime.beginExternalDomainRetirement(leaseB!.generation, leaseB!.leaseId)).toBe(true);
    expect(runtime.getStatus(true).fallbackReason).toBe("webgpu-domain-retirement-pending");

    const blockedWhileRetiring = await runtime.acquireExternalDomainLease("2d-media");
    expect(blockedWhileRetiring).toBeNull();
    expect(runtime.getHandoffTelemetry().peakActiveDevices).toBe(1);

    expect(runtime.confirmExternalDomainRetirement(leaseB!.generation, leaseB!.leaseId)).toBe(true);
    const leaseC = await runtime.acquireExternalDomainLease("2d-media");
    expect(leaseC).not.toBeNull();
    expect(leaseC!.generation).toBeGreaterThan(leaseB!.generation);
    expect(leaseC!.leaseId).not.toBe(leaseB!.leaseId);
    expect(runtime.getHandoffTelemetry().peakActiveDevices).toBe(1);

    runtime.dispose();
    coordinator.dispose();
  });
});
