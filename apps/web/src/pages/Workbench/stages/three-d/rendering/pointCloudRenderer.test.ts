import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWorkbenchMediaBudget } from "../../../stage/shared/workbenchMediaBudget";
import {
  getWorkbenchGpuRuntime,
  resetWorkbenchGpuRuntimeForTests,
  WorkbenchGpuRuntime,
} from "../../../engine-gpu/runtime";

const threeMockState = vi.hoisted(() => ({
  ctorCalls: [] as Array<Record<string, unknown>>,
  disposeCalls: 0,
  forceContextLossCalls: 0,
  onErrorCalls: [] as Array<Record<string, unknown>>,
  initShouldFail: false,
}));

vi.mock("three/webgpu", () => {
  class MockWebGPURenderer {
    readonly domElement = document.createElement("canvas");
    autoClear = false;
    _samples: number;
    backend: { isWebGPUBackend: boolean; compatibilityMode: boolean };
    onDeviceLost: (info: { api?: string; reason?: string; message?: string }) => void = () => {};
    onError = (info: Record<string, unknown>) => {
      threeMockState.onErrorCalls.push(info);
    };
    private readonly params: Record<string, unknown>;

    constructor(params: Record<string, unknown>) {
      this.params = params;
      threeMockState.ctorCalls.push(params);
      this._samples = params.antialias === true ? 4 : 0;
      this.backend = {
        isWebGPUBackend: !params.forceWebGL,
        compatibilityMode: false,
      };
    }

    async init(): Promise<void> {
      if (!this.params.forceWebGL && threeMockState.initShouldFail) {
        throw new Error("mock-three-webgpu-init-error");
      }
      if (!this.params.forceWebGL) {
        const device = this.params.device as GPUDevice | undefined;
        if (!device) {
          throw new Error("expected injected shared GPUDevice");
        }
        const compatibilityMode = !device.features?.has("core-features-and-limits");
        this.backend.compatibilityMode = compatibilityMode;
        if (compatibilityMode) {
          this._samples = 0;
        }
        device.onuncapturederror = (event: GPUUncapturedErrorEvent) => {
          this.onError({
            api: "WebGPU",
            message: event.error?.message ?? "unknown",
          });
        };
      }
    }

    setPixelRatio() {}
    setSize() {}
    setClearColor() {}
    setScissorTest() {}
    setScissor() {}
    setViewport() {}
    clearDepth() {}
    clear() {}
    async compileAsync() {}
    render() {}
    dispose() {
      threeMockState.disposeCalls += 1;
    }
    forceContextLoss() {
      threeMockState.forceContextLossCalls += 1;
    }
  }

  return {
    WebGPURenderer: MockWebGPURenderer,
    UnsignedByteType: 1009,
  };
});

import {
  createPointCloudRenderer,
  disposePointCloudRenderer,
  pointCloudRendererModeFromExperiment,
  readPointCloudWebGpuEnabled,
  UNIFIED_WEBGPU_STORAGE_KEY,
  writePointCloudWebGpuEnabled,
} from "./pointCloudRenderer";

function createSharedRuntimeFixture(options?: {
  features?: readonly string[];
  isFallbackAdapter?: boolean;
}) {
  const features = options?.features ?? [
    "core-features-and-limits",
    "float32-filterable",
    "depth32float-stencil8",
    "depth-clip-control",
    "timestamp-query",
  ];
  const addEventListeners = new Map<string, Set<(event: GPUUncapturedErrorEvent) => void>>();
  let resolveLost!: (info: GPUDeviceLostInfo) => void;
  const destroyMock = vi.fn();
  const device = {
    features: new Set(features),
    limits: {
      maxBufferSize: 1024 * 1024 * 1024,
      maxStorageBufferBindingSize: 512 * 1024 * 1024,
    },
    onuncapturederror: null as ((this: GPUDevice, ev: GPUUncapturedErrorEvent) => unknown) | null,
    lost: new Promise<GPUDeviceLostInfo>((resolve) => {
      resolveLost = resolve;
    }),
    addEventListener: vi.fn((type: string, fn: (event: GPUUncapturedErrorEvent) => void) => {
      if (!addEventListeners.has(type)) addEventListeners.set(type, new Set());
      addEventListeners.get(type)!.add(fn);
    }),
    removeEventListener: vi.fn((type: string, fn: (event: GPUUncapturedErrorEvent) => void) => {
      addEventListeners.get(type)?.delete(fn);
    }),
    destroy: destroyMock,
    queue: {
      writeBuffer: vi.fn(),
      submit: vi.fn(),
      onSubmittedWorkDone: vi.fn(async () => undefined),
    },
  } as unknown as GPUDevice;

  const adapter = {
    info: {
      vendor: "nvidia",
      architecture: options?.isFallbackAdapter ? "swiftshader" : "ampere",
      device: "rtx-3090",
      description: options?.isFallbackAdapter ? "SwiftShader" : "NVIDIA RTX 3090",
      isFallbackAdapter: options?.isFallbackAdapter ?? false,
    },
    features: new Set(features),
    requestDevice: vi.fn(async () => device),
  } as unknown as GPUAdapter;

  const coordinator = createWorkbenchMediaBudget({ deviceMemory: 8 });
  let clockMs = 1_000;
  const runtime = new WorkbenchGpuRuntime({
    coordinator,
    now: () => clockMs,
    cooldownMs: 30_000,
    gpu: {
      requestAdapter: vi.fn(async () => adapter),
      getPreferredCanvasFormat: () => "rgba8unorm",
    },
  });

  return {
    runtime,
    coordinator,
    device,
    adapter,
    destroyMock,
    advanceClock: (ms: number) => {
      clockMs += ms;
    },
    triggerDeviceLost: (reason = "unknown", message = "gpu-reset") => {
      resolveLost({ reason, message } as GPUDeviceLostInfo);
    },
    dispatchUncapturedError: (message: string) => {
      const event = { error: { message } } as unknown as GPUUncapturedErrorEvent;
      device.onuncapturederror?.call(device, event);
      for (const listener of addEventListeners.get("uncapturederror") ?? []) {
        listener(event);
      }
    },
  };
}

describe("pointCloudRenderer unified WebGPU mode", () => {
  beforeEach(() => {
    window.localStorage.clear();
    threeMockState.ctorCalls.length = 0;
    threeMockState.disposeCalls = 0;
    threeMockState.forceContextLossCalls = 0;
    threeMockState.onErrorCalls.length = 0;
    threeMockState.initShouldFail = false;
  });

  afterEach(() => {
    resetWorkbenchGpuRuntimeForTests();
    vi.restoreAllMocks();
  });

  it("defaults to webgpu on a fresh browser profile", () => {
    expect(readPointCloudWebGpuEnabled()).toBe(true);
    expect(pointCloudRendererModeFromExperiment()).toBe("webgpu");
    expect(pointCloudRendererModeFromExperiment(false)).toBe("webgl2-fallback");
  });

  it("round-trips the unified WebGPU toggle for WebGL2 fallback", () => {
    writePointCloudWebGpuEnabled(false);
    expect(window.localStorage.getItem(UNIFIED_WEBGPU_STORAGE_KEY)).toBe("0");
    expect(readPointCloudWebGpuEnabled()).toBe(false);
    expect(pointCloudRendererModeFromExperiment()).toBe("webgl2-fallback");

    writePointCloudWebGpuEnabled(true);
    expect(window.localStorage.getItem(UNIFIED_WEBGPU_STORAGE_KEY)).toBe("1");
    expect(readPointCloudWebGpuEnabled()).toBe(true);
    expect(pointCloudRendererModeFromExperiment()).toBe("webgpu");
  });

  it("injects WorkbenchGpuRuntime session.device, preserves MSAA, chains onuncapturederror, and never destroys the shared device on dispose", async () => {
    const fixture = createSharedRuntimeFixture();
    const priorMessages: string[] = [];
    const priorHandler = (event: GPUUncapturedErrorEvent) => {
      priorMessages.push(event.error?.message ?? "");
    };
    fixture.device.onuncapturederror = priorHandler;

    const surface = await createPointCloudRenderer({
      mode: "webgpu",
      antialias: true,
      runtime: fixture.runtime,
    });

    expect(surface.status.actualBackend).toBe("webgpu");
    expect(surface.status.sharedDevice).toBe(true);
    expect(surface.status.msaaSamples).toBeGreaterThan(0);
    expect(surface.status.sessionGeneration).toBe(1);
    expect(threeMockState.ctorCalls[0]?.device).toBe(fixture.device);
    expect(fixture.adapter.requestDevice).toHaveBeenCalledTimes(1);

    const errEvent = { error: { message: "shader-warning" } } as unknown as GPUUncapturedErrorEvent;
    fixture.device.onuncapturederror?.call(fixture.device, errEvent);
    expect(priorMessages).toEqual(["shader-warning"]);
    expect(threeMockState.onErrorCalls).toEqual([{ api: "WebGPU", message: "shader-warning" }]);

    disposePointCloudRenderer(surface.renderer);
    expect(threeMockState.disposeCalls).toBe(1);
    expect(threeMockState.forceContextLossCalls).toBe(0);
    expect(fixture.destroyMock).not.toHaveBeenCalled();
    expect(fixture.device.onuncapturederror).toBe(priorHandler);

    fixture.runtime.dispose();
    expect(fixture.destroyMock).toHaveBeenCalledTimes(1);
    fixture.coordinator.dispose();
  });

  it("falls back to WebGL2 with unified software-adapter reason and trips shared circuit breaker on device loss", async () => {
    const swFixture = createSharedRuntimeFixture({ isFallbackAdapter: true });
    const swSurface = await createPointCloudRenderer({
      mode: "webgpu",
      runtime: swFixture.runtime,
    });
    expect(swSurface.status.actualBackend).toBe("webgl2-fallback");
    expect(swSurface.status.fallbackReason).toBe("webgpu-software-adapter");
    expect(swFixture.adapter.requestDevice).not.toHaveBeenCalled();
    disposePointCloudRenderer(swSurface.renderer);
    expect(threeMockState.forceContextLossCalls).toBe(1);
    swFixture.runtime.dispose();
    swFixture.coordinator.dispose();

    const hwFixture = createSharedRuntimeFixture();
    const onLost = vi.fn();
    const hwSurface = await createPointCloudRenderer({
      mode: "webgpu",
      runtime: hwFixture.runtime,
      onDeviceLost: onLost,
    });
    expect(hwSurface.status.actualBackend).toBe("webgpu");
    const internalRenderer = hwSurface.renderer as unknown as {
      onDeviceLost: (info: { api?: string; reason?: string; message?: string }) => void;
    };
    internalRenderer.onDeviceLost({ api: "WebGPU", reason: "unknown", message: "vk-lost" });
    expect(onLost).toHaveBeenCalledWith("WebGPU: unknown: vk-lost");
    expect(hwFixture.runtime.getCircuitState().kind).toBe("cooldown");

    const cooldownSurface = await createPointCloudRenderer({
      mode: "webgpu",
      runtime: hwFixture.runtime,
    });
    expect(cooldownSurface.status.actualBackend).toBe("webgl2-fallback");
    expect(cooldownSurface.status.fallbackReason).toContain("vk-lost");
    disposePointCloudRenderer(hwSurface.renderer);
    disposePointCloudRenderer(cooldownSurface.renderer);
    hwFixture.runtime.dispose();
    hwFixture.coordinator.dispose();
  });

  it("shares circuit-breaker state on the singleton runtime used by usePointCloudScene", () => {
    const runtime = getWorkbenchGpuRuntime();
    runtime.simulateDeviceLossForTesting("shared-circuit-loss");
    expect(runtime.getCircuitState().kind).toBe("cooldown");
    expect(runtime.getCircuitState().reason).toContain("shared-circuit-loss");
  });
});
