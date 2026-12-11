import { act, renderHook } from "@testing-library/react";
import * as d from "typegpu/data";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWorkbenchMediaBudget } from "../stage/shared/workbenchMediaBudget";
import {
  CLAHE_COMPUTE_AND_PRESENT_WGSL,
  RASTER_NORMALIZE_WGSL,
  TILE_COMPOSITE_WGSL,
} from "./clahePipeline";
import { WorkbenchGpuRuntime } from "./runtime";
import {
  ClaheUniformsSchema,
  RasterNormalizeUniformsSchema,
  TileQuadInstanceSchema,
  ViewportUniformsSchema,
  type GpuTileDrawEntry,
} from "./schemas";
import { GpuTileAtlas } from "./tileAtlas";
import {
  readUnifiedWebGpuExperiment,
  UNIFIED_WEBGPU_STORAGE_KEY,
  useUnifiedWebGpuExperiment,
  writeUnifiedWebGpuExperiment,
} from "./unifiedGpuExperiment";
import { EXTERNAL_VIDEO_BLIT_WGSL, VideoExternalTextureBlitter } from "./videoExternalPipeline";
import {
  clearVideoFrameGpuSinksForTesting,
  hasVideoFrameGpuSink,
  ingestVideoFrameIntoGpuSink,
  registerVideoFrameGpuSink,
} from "./videoFrameSinkRegistry";

function createMockGpuEnvironment() {
  let lostResolver: ((info: GPUDeviceLostInfo) => void) | null = null;
  let destroyedCount = 0;

  const mockDevice = {
    limits: {
      maxTextureDimension2D: 8192,
      maxTextureArrayLayers: 256,
    },
    lost: new Promise<GPUDeviceLostInfo>((resolve) => {
      lostResolver = resolve;
    }),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    destroy: vi.fn(() => {
      destroyedCount += 1;
    }),
    createTexture: vi.fn(() => ({
      createView: vi.fn(() => ({})),
      destroy: vi.fn(),
    })),
    queue: {
      copyExternalImageToTexture: vi.fn(),
      writeBuffer: vi.fn(),
      submit: vi.fn(),
    },
  } as unknown as GPUDevice;

  const mockAdapter = {
    info: {
      vendor: "nvidia",
      architecture: "ampere",
      device: "rtx-3090",
      description: "Mock Ampere",
      isFallbackAdapter: false,
    },
    features: new Set<string>(["timestamp-query"]),
    requestDevice: vi.fn(async () => mockDevice),
  } as unknown as GPUAdapter;

  const mockGpu = {
    requestAdapter: vi.fn(async () => mockAdapter),
    getPreferredCanvasFormat: vi.fn((): GPUTextureFormat => "rgba8unorm"),
  } as unknown as GPU;

  return {
    mockGpu,
    mockAdapter,
    mockDevice,
    getDestroyedCount: () => destroyedCount,
    triggerNaturalDeviceLost: (reason = "destroyed", message = "Simulated GPU reset") => {
      lostResolver?.({ reason, message } as GPUDeviceLostInfo);
    },
  };
}

describe("unifiedGpuExperiment", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("defaults to false, persists toggles, and honors ?unifiedGpu query overrides", () => {
    expect(readUnifiedWebGpuExperiment("", localStorage)).toBe(false);
    expect(readUnifiedWebGpuExperiment("?unifiedGpu=1", localStorage)).toBe(true);

    const { result } = renderHook(() => useUnifiedWebGpuExperiment());
    expect(result.current).toBe(false);

    act(() => {
      writeUnifiedWebGpuExperiment(true);
    });
    expect(localStorage.getItem(UNIFIED_WEBGPU_STORAGE_KEY)).toBe("1");
    expect(result.current).toBe(true);
    expect(readUnifiedWebGpuExperiment("?unifiedGpu=0", localStorage)).toBe(false);
  });
});

describe("TypeGPU schemas and resolved WGSL pipelines", () => {
  it("enforces exact WGSL aligned struct sizes across CPU and GPU", () => {
    expect(d.sizeOf(ViewportUniformsSchema)).toBe(32);
    expect(d.sizeOf(TileQuadInstanceSchema)).toBe(48);
    expect(d.sizeOf(ClaheUniformsSchema)).toBe(40);
    expect(d.sizeOf(RasterNormalizeUniformsSchema)).toBe(32);
  });

  it("resolves TypeGPU struct definitions cleanly into all three WGSL modules", () => {
    expect(TILE_COMPOSITE_WGSL).toContain("fn vsTileComposite");
    expect(TILE_COMPOSITE_WGSL).toContain("worldRect: vec4f");
    expect(CLAHE_COMPUTE_AND_PRESENT_WGSL).toContain("fn buildHistogram");
    expect(CLAHE_COMPUTE_AND_PRESENT_WGSL).toContain("fn buildCdf");
    expect(CLAHE_COMPUTE_AND_PRESENT_WGSL).toContain("fn fsPresentPremultiplied");
    expect(RASTER_NORMALIZE_WGSL).toContain("fn normalizeMain");
  });
});

describe("WorkbenchGpuRuntime lifecycle, VRAM budget, and circuit breaker", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("marks runtime unavailable when navigator.gpu is absent", async () => {
    const coordinator = createWorkbenchMediaBudget({ deviceMemory: 8 });
    const runtime = new WorkbenchGpuRuntime({ coordinator, gpu: null });
    const session = await runtime.acquireSession();
    expect(session).toBeNull();
    const status = runtime.getStatus(true);
    expect(status.active).toBe(false);
    expect(status.fallbackReason).toBe("webgpu-navigator-unavailable");
    runtime.dispose();
    coordinator.dispose();
  });

  it("accounts VRAM bytes in workbenchMediaBudget, trips cooldown on device.lost, and recovers after cooldown", async () => {
    let clockMs = 1_000;
    const coordinator = createWorkbenchMediaBudget({ deviceMemory: 8 });
    const env1 = createMockGpuEnvironment();
    let activeGpu = env1.mockGpu;

    const runtime = new WorkbenchGpuRuntime({
      coordinator,
      now: () => clockMs,
      cooldownMs: 30_000,
      gpu: {
        requestAdapter: (opts) => activeGpu.requestAdapter(opts),
        getPreferredCanvasFormat: () => activeGpu.getPreferredCanvasFormat(),
      },
    });

    const session = await runtime.acquireSession();
    expect(session).not.toBeNull();
    runtime.syncBufferVramBytes(16 * 1024 * 1024);
    runtime.syncAtlasVramBytes(32 * 1024 * 1024);
    runtime.recordFrameTelemetry({ backend: "webgpu", mainSubmitMs: 0.06, gpuPassMs: 3.24 });

    const readyStatus = runtime.getStatus(true);
    expect(readyStatus.active).toBe(true);
    expect(readyStatus.backend).toBe("webgpu");
    expect(readyStatus.adapterVendor).toBe("nvidia");
    expect(readyStatus.adapterArchitecture).toBe("ampere");
    expect(readyStatus.hasTimestampQuery).toBe(true);
    expect(readyStatus.allocatedVramBytes).toBe(48 * 1024 * 1024);

    env1.triggerNaturalDeviceLost("unknown", "GPU hung");
    await Promise.resolve();

    const lostStatus = runtime.getStatus(true);
    expect(lostStatus.active).toBe(false);
    expect(lostStatus.allocatedVramBytes).toBe(0);
    expect(lostStatus.fallbackReason).toContain("webgpu-device-lost");

    clockMs += 10_000;
    expect(await runtime.acquireSession()).toBeNull();

    const env2 = createMockGpuEnvironment();
    activeGpu = env2.mockGpu;
    clockMs += 25_000;
    const recovered = await runtime.acquireSession();
    expect(recovered).not.toBeNull();
    expect(recovered?.generation).toBeGreaterThan(session!.generation);

    runtime.dispose();
    expect(runtime.getStatus(true).allocatedVramBytes).toBe(0);
    coordinator.dispose();
  });
});

describe("GpuTileAtlas slot caching, LRU eviction, and VRAM release", () => {
  it("reuses cached tile layers without re-uploading and evicts unpinned LRU slots when full", () => {
    const env = createMockGpuEnvironment();
    let reportedVram = 0;
    const atlas = new GpuTileAtlas({
      device: env.mockDevice,
      initialSlotSize: 512,
      maxLayers: 4,
      onVramBytesChange: (bytes) => {
        reportedVram = bytes;
      },
    });

    const makeTile = (key: string, size = 256): GpuTileDrawEntry => ({
      key,
      image: { id: key } as unknown as CanvasImageSource,
      decodedWidth: size,
      decodedHeight: size,
      crop: { x: 0, y: 0, width: size, height: size },
      world: { x: 0, y: 0, width: size, height: size },
    });

    const t0 = makeTile("0/0/0");
    const t1 = makeTile("0/0/1");
    const t2 = makeTile("0/1/0");
    const t3 = makeTile("0/1/1");
    const t4 = makeTile("0/2/0");

    atlas.beginFrame();
    const l0 = atlas.ensureTileLayer("img-1", t0);
    const l1 = atlas.ensureTileLayer("img-1", t1);
    expect(l0).toBe(0);
    expect(l1).toBe(1);
    expect(reportedVram).toBe(512 * 512 * 4 * 4);
    expect(env.mockDevice.queue.copyExternalImageToTexture).toHaveBeenCalledTimes(2);

    atlas.beginFrame();
    expect(atlas.ensureTileLayer("img-1", t0)).toBe(0);
    expect(env.mockDevice.queue.copyExternalImageToTexture).toHaveBeenCalledTimes(2);
    expect(atlas.ensureTileLayer("img-1", t2)).toBe(2);
    expect(atlas.ensureTileLayer("img-1", t3)).toBe(3);
    expect(atlas.ensureTileLayer("img-1", t4)).toBe(1);

    atlas.beginFrame();
    const freed = atlas.evictToBytes(1024);
    expect(freed).toBe(512 * 512 * 4 * 4);
    expect(reportedVram).toBe(0);

    atlas.dispose();
  });
});

describe("VideoExternalTextureBlitter and VideoFrame GPU sink lifecycle (PR-2)", () => {
  afterEach(() => {
    clearVideoFrameGpuSinksForTesting();
  });

  it("compiles external texture WGSL and enforces zero leaked VideoFrame handles across 200 rapid seeks and import throws", () => {
    expect(EXTERNAL_VIDEO_BLIT_WGSL).toContain("texture_external");
    expect(EXTERNAL_VIDEO_BLIT_WGSL).toContain("textureSampleBaseClampToEdge");

    class MockVideoFrame {
      closed = false;
      readonly close = vi.fn(() => {
        this.closed = true;
      });
    }

    const prevVideoFrame = (globalThis as { VideoFrame?: unknown }).VideoFrame;
    (globalThis as { VideoFrame?: unknown }).VideoFrame = MockVideoFrame;

    try {
      let shouldThrowOnImport = false;
      let submittedCount = 0;

      const device = {
        createSampler: vi.fn(() => ({})),
        createShaderModule: vi.fn(() => ({})),
        createBindGroupLayout: vi.fn(() => ({})),
        createPipelineLayout: vi.fn(() => ({})),
        createRenderPipeline: vi.fn(() => ({})),
        createBindGroup: vi.fn(() => ({})),
        importExternalTexture: vi.fn(() => {
          if (shouldThrowOnImport) {
            throw new Error("expired-external-texture");
          }
          return {};
        }),
        createTexture: vi.fn(() => ({
          createView: vi.fn(() => ({})),
          destroy: vi.fn(),
        })),
        createCommandEncoder: vi.fn(() => ({
          beginRenderPass: vi.fn(() => ({
            setPipeline: vi.fn(),
            setBindGroup: vi.fn(),
            draw: vi.fn(),
            end: vi.fn(),
          })),
          finish: vi.fn(() => ({})),
        })),
        queue: {
          submit: vi.fn(() => {
            submittedCount += 1;
          }),
        },
      } as unknown as GPUDevice;

      const blitter = new VideoExternalTextureBlitter(device);
      const targetTexture = blitter.allocateTargetTexture(1920, 1080);

      const createdFrames: MockVideoFrame[] = [];
      for (let i = 0; i < 200; i += 1) {
        shouldThrowOnImport = i % 25 === 24;
        const vf = new MockVideoFrame();
        createdFrames.push(vf);
        const ok = blitter.ingestToTextureAndSubmit({
          source: vf as unknown as VideoFrame,
          targetTexture,
        });
        expect(ok).toBe(!shouldThrowOnImport);
        expect(vf.closed).toBe(true);
        expect(vf.close).toHaveBeenCalledTimes(1);
      }

      const leaked = createdFrames.filter((f) => !f.closed).length;
      expect(leaked).toBe(0);
      expect(submittedCount).toBe(192);
      expect(blitter.getStats()).toEqual({
        ingestedFrames: 192,
        closedVideoFrames: 200,
        importFailures: 8,
      });

      const fakeVideoEl = {
        readyState: 4,
        videoWidth: 1920,
        videoHeight: 1080,
      } as HTMLVideoElement;
      shouldThrowOnImport = false;
      expect(
        blitter.ingestToTextureAndSubmit({
          source: fakeVideoEl,
          targetTexture,
        }),
      ).toBe(true);
      expect(blitter.getStats().closedVideoFrames).toBe(200);
    } finally {
      if (prevVideoFrame === undefined) {
        delete (globalThis as { VideoFrame?: unknown }).VideoFrame;
      } else {
        (globalThis as { VideoFrame?: unknown }).VideoFrame = prevVideoFrame;
      }
    }
  });

  it("registers, dispatches, isolates errors, and unregisters direct VideoFrame GPU sinks", () => {
    expect(hasVideoFrameGpuSink("task-video-1")).toBe(false);
    const ingestedIndices: number[] = [];
    const unregister = registerVideoFrameGpuSink("task-video-1", (payload) => {
      if (payload.frameIndex < 0) throw new Error("synthetic-sink-failure");
      ingestedIndices.push(payload.frameIndex);
      return true;
    });

    expect(hasVideoFrameGpuSink("task-video-1")).toBe(true);
    expect(
      ingestVideoFrameIntoGpuSink("task-video-1", {
        frameIndex: 12,
        videoFrame: {} as VideoFrame,
        width: 1920,
        height: 1080,
      }),
    ).toBe(true);
    expect(
      ingestVideoFrameIntoGpuSink("task-video-1", {
        frameIndex: -1,
        videoFrame: {} as VideoFrame,
        width: 1920,
        height: 1080,
      }),
    ).toBe(false);
    expect(ingestedIndices).toEqual([12]);

    unregister();
    expect(hasVideoFrameGpuSink("task-video-1")).toBe(false);
    expect(
      ingestVideoFrameIntoGpuSink("task-video-1", {
        frameIndex: 13,
        videoFrame: {} as VideoFrame,
        width: 1920,
        height: 1080,
      }),
    ).toBe(false);
  });
});
