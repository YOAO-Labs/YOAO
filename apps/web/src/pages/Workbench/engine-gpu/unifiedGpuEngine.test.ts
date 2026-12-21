import type { Annotation } from "@/types";
import * as THREE from "three";
import { act, renderHook } from "@testing-library/react";
import * as d from "typegpu/data";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fitBottom, fitSize, fitSizeAndBottom } from "../stages/three-d/geometry/autofit";
import { AutoPointBudgetController } from "../stages/three-d/rendering/autoPointBudget";
import { DEFAULT_ANNOTATION_VISUAL } from "../stage/annotationVisual";
import { collectOuterRings } from "../stage/shared/geometry/evenOddFill";
import { encodeCocoRle } from "../stage/shared/geometry/maskRle";
import { DEFAULT_CLAHE_PARAMS } from "../stage/shared/mediaImageEnhancer";
import {
  SparseMaskTileStore,
  type SparseMaskTileBackend,
} from "../stage/shared/sparseMaskTileStore";
import { createWorkbenchMediaBudget } from "../stage/shared/workbenchMediaBudget";
import {
  CLAHE_COMPUTE_AND_PRESENT_WGSL,
  RASTER_NORMALIZE_WGSL,
  TILE_COMPOSITE_WGSL,
  WebGpuClaheSurfaceRenderer,
  type WebGpuClaheFrameRequest,
} from "./clahePipeline";
import { GpuR32UintPicker } from "./gpuPicker";
import {
  BRUSH_3D_MASK_COMPUTE_WGSL,
  Brush3dUniformsSchema,
  CUBOID_FIT_COMPUTE_WGSL,
  CuboidFitUniformsSchema,
  fitCuboidLimitsCpuFallback,
  floatToSortableUint,
  GpuCuboidFitCompute,
  selectPointMaskInScreenDiscCpu,
  sortableUintToFloat,
} from "./cuboidFitCompute";
import {
  decodePackedOctreeNodeV1,
  encodePackedOctreeNodeV1,
  OCTREE_UNPACK_CULL_WGSL,
  OctreeUnpackUniformsSchema,
  parsePointCloudLodManifestV1,
  selectOctreeLodNodes,
} from "./octreeCullCompute";
import {
  BIT_MASK_TILE_WGSL,
  GpuBitMaskTileInstanceSchema,
  IncrementalBitMaskPacker,
  packAlphaBytesToU32Words,
  packBitBytesToU32Words,
  packCompareCodesToU32Words,
  readPackedCompareCodeOracle,
  readPackedMaskBitOracle,
} from "./maskBitTileShader";
import { WorkbenchGpuRuntime } from "./runtime";
import {
  ClaheUniformsSchema,
  GPU_BUFFER_USAGE,
  GPU_MAP_MODE,
  GPU_SHADER_STAGE,
  GPU_TEXTURE_USAGE,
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
import { VECTOR_INSTANCED_WGSL, VectorMaskGpuPass } from "./VectorMaskGpuPass";
import {
  GpuCircleInstanceSchema,
  GpuObbInstanceSchema,
  GpuSegmentInstanceSchema,
  GpuTriangleVertexSchema,
  IncrementalVectorScenePacker,
  pointInOuterRingsEvenOdd,
  pointInTriangulatedCoords,
  selectDeclutteredLabels,
  triangulateEvenOddRings,
  VectorViewportUniformsSchema,
} from "./vectorPacker";
import { EXTERNAL_VIDEO_BLIT_WGSL, VideoExternalTextureBlitter } from "./videoExternalPipeline";
import {
  clearVideoFrameGpuSinksForTesting,
  hasVideoFrameGpuSink,
  ingestVideoFrameIntoGpuSink,
  registerVideoFrameGpuSink,
} from "./videoFrameSinkRegistry";

function createMockGpuEnvironment() {
  const g = globalThis as Record<string, unknown>;
  if (!g.GPUBufferUsage) g.GPUBufferUsage = GPU_BUFFER_USAGE;
  if (!g.GPUTextureUsage) g.GPUTextureUsage = GPU_TEXTURE_USAGE;
  if (!g.GPUShaderStage) g.GPUShaderStage = GPU_SHADER_STAGE;
  if (!g.GPUMapMode) g.GPUMapMode = GPU_MAP_MODE;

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

  it("defaults to true, persists toggles, and honors ?unifiedGpu query overrides", () => {
    expect(readUnifiedWebGpuExperiment("", localStorage)).toBe(true);
    expect(readUnifiedWebGpuExperiment("?unifiedGpu=0", localStorage)).toBe(false);

    const { result } = renderHook(() => useUnifiedWebGpuExperiment());
    expect(result.current).toBe(true);

    act(() => {
      writeUnifiedWebGpuExperiment(false);
    });
    expect(localStorage.getItem(UNIFIED_WEBGPU_STORAGE_KEY)).toBe("0");
    expect(result.current).toBe(false);
    expect(readUnifiedWebGpuExperiment("?unifiedGpu=1", localStorage)).toBe(true);
  });
});

describe("TypeGPU schemas and resolved WGSL pipelines", () => {
  it("enforces exact WGSL aligned struct sizes across CPU and GPU", () => {
    expect(d.sizeOf(ViewportUniformsSchema)).toBe(32);
    expect(d.sizeOf(TileQuadInstanceSchema)).toBe(48);
    expect(d.sizeOf(ClaheUniformsSchema)).toBe(40);
    expect(d.sizeOf(RasterNormalizeUniformsSchema)).toBe(32);
    expect(d.sizeOf(VectorViewportUniformsSchema)).toBe(48);
    expect(d.sizeOf(GpuObbInstanceSchema)).toBe(48);
    expect(d.sizeOf(GpuTriangleVertexSchema)).toBe(32);
    expect(d.sizeOf(GpuSegmentInstanceSchema)).toBe(48);
    expect(d.sizeOf(GpuCircleInstanceSchema)).toBe(48);
    expect(d.sizeOf(GpuBitMaskTileInstanceSchema)).toBe(48);
  });

  it("resolves TypeGPU struct definitions cleanly into all WGSL modules", () => {
    expect(TILE_COMPOSITE_WGSL).toContain("fn vsTileComposite");
    expect(TILE_COMPOSITE_WGSL).toContain("worldRect: vec4f");
    expect(CLAHE_COMPUTE_AND_PRESENT_WGSL).toContain("fn buildHistogram");
    expect(CLAHE_COMPUTE_AND_PRESENT_WGSL).toContain("fn buildCdf");
    expect(CLAHE_COMPUTE_AND_PRESENT_WGSL).toContain("fn fsPresentPremultiplied");
    expect(RASTER_NORMALIZE_WGSL).toContain("fn normalizeMain");
    expect(VECTOR_INSTANCED_WGSL).toContain("fn vsPolyTri");
    expect(VECTOR_INSTANCED_WGSL).toContain("fn fsObbColor");
    expect(VECTOR_INSTANCED_WGSL).toContain("fn fsSegmentPick");
    expect(VECTOR_INSTANCED_WGSL).toContain("fn fsCirclePick");
    expect(BIT_MASK_TILE_WGSL).toContain("fn vsBitMaskTile");
    expect(BIT_MASK_TILE_WGSL).toContain("fn fsBitMaskColor");
    expect(BIT_MASK_TILE_WGSL).toContain("fn fsBitMaskPick");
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
    const buffers = runtime.registerBuffers();
    buffers.sync({ kind: "media", bytes: 16 * 1024 * 1024 });
    const atlasBudget = runtime.registerTileAtlas(() => 0);
    atlasBudget.syncBytes(32 * 1024 * 1024);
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
    const recoveredAtlasBudget = runtime.registerTileAtlas(() => 0);
    recoveredAtlasBudget.syncBytes(64 * 1024 * 1024);
    buffers.sync({ kind: "media", bytes: 16 * 1024 * 1024 });
    buffers.dispose();
    atlasBudget.syncBytes(32 * 1024 * 1024);
    atlasBudget.dispose();
    expect(runtime.getStatus(true).allocatedVramBytes).toBe(64 * 1024 * 1024);

    runtime.dispose();
    expect(runtime.getStatus(true).allocatedVramBytes).toBe(0);
    coordinator.dispose();
  });
});

describe("GpuTileAtlas slot caching, LRU eviction, and VRAM release", () => {
  it("keeps an entire 4K viewport resident across pans within the device and memory limits", () => {
    const { mockDevice: device } = createMockGpuEnvironment();
    const atlas = new GpuTileAtlas({ device });
    const tiles: GpuTileDrawEntry[] = Array.from({ length: 60 }, (_, i) => ({
      key: String(i),
      image: document.createElement("canvas"),
      decodedWidth: 384,
      decodedHeight: 360,
      crop: { x: 0, y: 0, width: 384, height: 360 },
      world: { x: (i % 10) * 384, y: Math.floor(i / 10) * 360, width: 384, height: 360 },
    }));
    const draw = (visible: GpuTileDrawEntry[]) => {
      const batch = atlas.prepareFrame(visible);
      expect(batch).toBeGreaterThan(0);
      visible.forEach((tile, index) => {
        if (index % batch === 0) atlas.beginFrame();
        expect(atlas.ensureTileLayer("image", tile)).not.toBeNull();
      });
    };
    draw(tiles.slice(0, 4));
    expect(atlas.allocatedBytes).toBeLessThanOrEqual(48 * 1024 * 1024);
    draw(tiles);
    vi.mocked(device.queue.copyExternalImageToTexture).mockClear();
    draw(tiles);
    expect(device.queue.copyExternalImageToTexture).not.toHaveBeenCalled();
    expect(atlas.residentTileCount).toBe(60);
    expect(atlas.allocatedBytes).toBeLessThanOrEqual(192 * 1024 * 1024);
    expect(
      atlas.prepareFrame(
        tiles.map((tile) => ({ ...tile, decodedWidth: 1024, decodedHeight: 1024 })),
      ),
    ).toBe(48);
    expect(atlas.allocatedBytes).toBe(192 * 1024 * 1024);
    atlas.dispose();
    const limited = new GpuTileAtlas({ device, maxLayers: 12 });
    expect(limited.prepareFrame(tiles)).toBe(12);
    limited.dispose();
  });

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

  it("tracks atlas generation across uploads and evictions without re-uploading resident tiles", () => {
    const env = createMockGpuEnvironment();
    const atlas = new GpuTileAtlas({
      device: env.mockDevice,
      initialSlotSize: 256,
      maxLayers: 4,
    });
    const img = document.createElement("canvas");
    const tile = {
      key: "z0:0:0",
      image: img,
      decodedWidth: 256,
      decodedHeight: 256,
      crop: { x: 0, y: 0, width: 256, height: 256 },
      world: { x: 0, y: 0, width: 256, height: 256 },
    };

    expect(atlas.generation).toBe(0);
    expect(atlas.ensureTileLayer("scene-a", tile)).toBe(0);
    const afterFirstUpload = atlas.generation;
    expect(afterFirstUpload).toBeGreaterThan(0);

    atlas.beginFrame();
    expect(atlas.ensureTileLayer("scene-a", tile)).toBe(0);
    expect(atlas.generation).toBe(afterFirstUpload);
    expect(env.mockDevice.queue.copyExternalImageToTexture).toHaveBeenCalledTimes(1);

    atlas.beginFrame();
    atlas.evictToBytes(1);
    expect(atlas.generation).toBeGreaterThan(afterFirstUpload);
    expect(atlas.residentTileCount).toBe(0);
    atlas.dispose();
  });
});

describe("WebGPU underlay atlas allocation", () => {
  it("renders and reads back base and retained video frames without allocating a tile atlas", async () => {
    const env = createMockGpuEnvironment();
    const atlasLabel = "workbench-gpu-tile-atlas";
    const createTexture = vi.fn((texture: GPUTextureDescriptor) => ({
      usage: texture.usage,
      createView: (view?: GPUTextureViewDescriptor) => ({ texture, view }),
      destroy: vi.fn(),
    }));
    const createBindGroup = vi.fn((desc: GPUBindGroupDescriptor) => desc);
    const renderPass = { setPipeline: vi.fn(), setBindGroup: vi.fn(), draw: vi.fn(), end: vi.fn() };
    const device = {
      ...env.mockDevice,
      createTexture,
      createBindGroup,
      importExternalTexture: vi.fn(() => ({})),
      createBuffer: (desc: GPUBufferDescriptor) => ({
        size: desc.size,
        destroy: vi.fn(),
        mapAsync: async () => undefined,
        getMappedRange: () => new ArrayBuffer(desc.size),
        unmap: vi.fn(),
      }),
      createSampler: vi.fn(() => ({})),
      createShaderModule: vi.fn(() => ({})),
      createBindGroupLayout: vi.fn(() => ({})),
      createPipelineLayout: vi.fn(() => ({})),
      createRenderPipeline: vi.fn(() => ({})),
      createComputePipeline: vi.fn(() => ({})),
      createCommandEncoder: () => ({
        beginRenderPass: () => renderPass,
        copyTextureToBuffer: vi.fn(),
        finish: vi.fn(() => ({})),
      }),
    } as unknown as GPUDevice;
    const coordinator = createWorkbenchMediaBudget({ deviceMemory: 8 });
    const runtime = new WorkbenchGpuRuntime({
      coordinator,
      gpu: {
        requestAdapter: async () => ({ ...env.mockAdapter, requestDevice: async () => device }),
        getPreferredCanvasFormat: () => "rgba8unorm",
      },
    });
    const session = await runtime.acquireSession();
    if (!session) throw new Error("Expected a WebGPU test session");
    const makeRenderer = () => {
      const canvas = document.createElement("canvas");
      const surfaceTexture = createTexture({ size: [2, 2], format: "rgba8unorm", usage: 0 });
      const context = { configure: vi.fn(), getCurrentTexture: () => surfaceTexture };
      vi.spyOn(canvas, "getContext").mockReturnValue(context as unknown as GPUCanvasContext);
      return new WebGpuClaheSurfaceRenderer(runtime, session, canvas);
    };
    const image = document.createElement("canvas");
    image.width = image.height = 2;
    const frame: WebGpuClaheFrameRequest = {
      sourceIdentity: "base",
      viewport: { canvasWidth: 2, canvasHeight: 2, dpr: 1, panX: 0, panY: 0, scale: 1 },
      baseImage: image,
      imageWidth: 2,
      imageHeight: 2,
      tiles: [],
      smoothing: true,
      enhanceParams: {
        brightness: 1,
        contrast: 1,
        gamma: 1,
        invert: false,
        clahe: DEFAULT_CLAHE_PARAMS,
        rawCssFilter: "",
      },
    };
    const atlasAllocations = () =>
      createTexture.mock.calls.filter(([desc]) => desc.label === atlasLabel);
    const atlasCommittedBytes = () =>
      coordinator
        .getSnapshot()
        .owners.find((owner) => owner.owner === "workbench-gpu-core:tile-atlas")?.committedBytes ??
      0;
    const lastCompositeAtlasBinding = () => {
      for (const [desc] of [...createBindGroup.mock.calls].reverse()) {
        const binding = Array.from(desc.entries).find((entry) => entry.binding === 5);
        if (binding) return binding.resource;
      }
      return null;
    };

    const still = makeRenderer();
    const video = makeRenderer();
    try {
      expect(still.renderFrame(frame)).toBe(true);
      expect(await still.readbackLastFrameRgba()).toMatchObject({ width: 2, height: 2 });
      expect(
        video.renderFrame({
          ...frame,
          sourceIdentity: "video",
          baseImage: null,
          externalVideo: {
            source: document.createElement("video"),
            width: 2,
            height: 2,
            frameToken: 1,
          },
        }),
      ).toBe(true);
      expect(await video.readbackLastFrameRgba()).toMatchObject({ width: 2, height: 2 });
      expect(device.importExternalTexture).toHaveBeenCalledTimes(1);
      const retained = {
        ...frame,
        sourceIdentity: "video",
        baseImage: null,
        retainedExternalFrame: { width: 2, height: 2, frameToken: 1 },
      };
      renderPass.draw.mockClear();
      expect(video.renderFrame({ ...retained, viewport: { ...frame.viewport, panX: 0.5 } })).toBe(
        true,
      );
      expect(renderPass.draw.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(await video.readbackLastFrameRgba()).toMatchObject({ width: 2, height: 2 });
      renderPass.draw.mockClear();
      expect(video.renderFrame(retained)).toBe(true);
      expect(renderPass.draw).toHaveBeenCalledOnce();
      expect(device.importExternalTexture).toHaveBeenCalledTimes(1);
      expect(
        video.renderFrame({
          ...retained,
          retainedExternalFrame: { ...retained.retainedExternalFrame, frameToken: 2 },
        }),
      ).toBe(false);
      expect(lastCompositeAtlasBinding()).toMatchObject({
        texture: { size: [1, 1, 1] },
        view: { dimension: "2d-array" },
      });
      expect(atlasAllocations()).toHaveLength(0);
      expect(atlasCommittedBytes()).toBe(0);

      const tiled = {
        ...frame,
        tiles: [
          {
            key: "0/0/0",
            image,
            decodedWidth: 2,
            decodedHeight: 2,
            crop: { x: 0, y: 0, width: 2, height: 2 },
            world: { x: 0, y: 0, width: 2, height: 2 },
          },
        ],
      };
      const baseline = runtime.getStatus(true).allocatedVramBytes;
      expect(still.renderFrame(tiled)).toBe(true);
      const bytesPerAtlas = atlasCommittedBytes();
      expect(bytesPerAtlas).toBeGreaterThan(0);
      expect(video.renderFrame(tiled)).toBe(true);
      expect(lastCompositeAtlasBinding()).toMatchObject({
        texture: { label: atlasLabel },
        view: { dimension: "2d-array" },
      });
      expect(atlasAllocations()).toHaveLength(2);
      expect(atlasCommittedBytes()).toBe(2 * bytesPerAtlas);
      expect(runtime.getStatus(true).allocatedVramBytes - baseline).toBe(2 * bytesPerAtlas);

      expect(still.renderFrame(frame)).toBe(true);
      expect(lastCompositeAtlasBinding()).toMatchObject({
        texture: { size: [1, 1, 1] },
        view: { dimension: "2d-array" },
      });
      expect(atlasAllocations()).toHaveLength(2);
      still.dispose();
      expect(atlasCommittedBytes()).toBe(bytesPerAtlas);
      expect(runtime.getStatus(true).allocatedVramBytes).toBe(bytesPerAtlas + baseline / 2);
      const overflow = Array.from({ length: 103 }, (_, key) => ({
        ...tiled.tiles[0],
        key: `1/${key}/0`,
      }));
      renderPass.draw.mockClear();
      expect(video.renderFrame({ ...frame, tiles: overflow })).toBe(true);
      const instances = renderPass.draw.mock.calls.reduce(
        (sum, [vertices, count]) => sum + (vertices === 6 ? count : 0),
        0,
      );
      expect(instances).toBe(1 + overflow.length);
      expect(
        video.renderFrame({
          ...frame,
          tiles: [overflow[0], { ...overflow[1], decodedWidth: 65536 }],
        }),
      ).toBe(false);
      video.dispose();
      expect(atlasCommittedBytes()).toBe(0);
      expect(runtime.getStatus(true).allocatedVramBytes).toBe(0);
    } finally {
      still.dispose();
      video.dispose();
      runtime.dispose();
      coordinator.dispose();
    }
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

describe("GPU vector triangulation, incremental dirty-slot packing, bit-masks, and r32uint picking (PR-3)", () => {
  it("matches even-odd interior/exterior parity across concave polygons, multi-holes, and multi_polygon islands", () => {
    const outerRings = collectOuterRings({
      multiPolygon: [
        {
          points: [
            [0.05, 0.05],
            [0.55, 0.05],
            [0.55, 0.25],
            [0.35, 0.25],
            [0.35, 0.45],
            [0.55, 0.45],
            [0.55, 0.65],
            [0.05, 0.65],
          ],
          holes: [
            [
              [0.12, 0.12],
              [0.26, 0.12],
              [0.26, 0.28],
              [0.12, 0.28],
            ],
            [
              [0.12, 0.38],
              [0.26, 0.38],
              [0.26, 0.56],
              [0.12, 0.56],
            ],
          ],
        },
        {
          points: [
            [0.65, 0.15],
            [0.92, 0.15],
            [0.88, 0.52],
            [0.78, 0.36],
            [0.68, 0.54],
          ],
        },
      ],
    });

    const triCoords = triangulateEvenOddRings(outerRings);
    expect(triCoords.length).toBeGreaterThan(18);
    expect(triCoords.length % 6).toBe(0);

    let insideCount = 0;
    let outsideCount = 0;
    for (let gy = 0; gy < 32; gy += 1) {
      const py = 0.023 + gy * 0.029;
      for (let gx = 0; gx < 32; gx += 1) {
        const px = 0.019 + gx * 0.03;
        const expected = pointInOuterRingsEvenOdd(px, py, outerRings);
        const actual = pointInTriangulatedCoords(px, py, triCoords);
        expect(actual).toBe(expected);
        if (expected) insideCount += 1;
        else outsideCount += 1;
      }
    }
    expect(insideCount).toBeGreaterThan(100);
    expect(outsideCount).toBeGreaterThan(400);
  });

  it.each([
    { caseName: "vertex limit", vertexCount: 5000 },
    { caseName: "ear-clipping work limit", vertexCount: 1700 },
  ])("keeps the outline pickable but drops the fill at the $caseName", ({ vertexCount }) => {
    const polygon: [number, number][] = Array.from({ length: vertexCount }, (_, i) => {
      const theta = (i * Math.PI * 2) / vertexCount;
      return [0.5 + 0.25 * Math.cos(theta), 0.5 + 0.25 * Math.sin(theta)];
    });
    const packer = new IncrementalVectorScenePacker();
    const packed = packer.packImageScene({
      imgW: 2048,
      imgH: 2048,
      visual: DEFAULT_ANNOTATION_VISUAL,
      fadedOpacity: 0.35,
      objectColorState: { mode: "class", seed: 1 },
      aiBoxes: [],
      visibleSortedUserBoxes: [
        {
          id: "contour",
          cls: "car",
          source: "manual",
          conf: 1,
          x: 0.25,
          y: 0.25,
          w: 0.5,
          h: 0.5,
          polygon,
        },
      ],
      excludedIds: new Set(),
    });

    expect(packed.triVertexCount).toBe(0);
    expect(packed.segCount).toBeGreaterThanOrEqual(1700);
    expect(packed.segCount).toBeLessThanOrEqual(4096);
    const hit = packer.pickExactAtNormalizedPoint(0.75, 0.5, 2048, 2048, 1);
    expect(hit?.annotationId).toBe("contour");
    expect(packed.pickIdToAnnotationId[hit?.pickId ?? 0]).toBe("contour");
    expect(packer.pickExactAtNormalizedPoint(0.5, 0.5, 2048, 2048, 1)).toBeNull();
  });

  it("does not keep partial fill when multiple islands share the ear-clipping budget", () => {
    const rings = [0.25, 0.75].map((cx) => ({
      points: Array.from({ length: 1100 }, (_, i): [number, number] => {
        const theta = (i * Math.PI * 2) / 1100;
        return [cx + 0.2 * Math.cos(theta), 0.5 + 0.2 * Math.sin(theta)];
      }),
    }));
    for (const ring of rings) {
      expect(
        pointInTriangulatedCoords(ring.points[0][0] - 0.2, 0.5, triangulateEvenOddRings([ring])),
      ).toBe(true);
    }
    expect(triangulateEvenOddRings(rings)).toHaveLength(0);
  });

  it("keeps a bounded outline for a multi-polygon with many distinct islands", () => {
    const multiPolygon: NonNullable<Annotation["multiPolygon"]> = Array.from(
      { length: 144 },
      (_, i) => {
        const x = (i % 12) / 12;
        const y = Math.floor(i / 12) / 12;
        return {
          points: [
            [x, y],
            [x + 0.05, y],
            [x + 0.05, y + 0.05],
            [x, y + 0.05],
          ],
        };
      },
    );
    const packer = new IncrementalVectorScenePacker();
    const packed = packer.packImageScene({
      imgW: 2048,
      imgH: 2048,
      visual: DEFAULT_ANNOTATION_VISUAL,
      fadedOpacity: 0.35,
      objectColorState: { mode: "class", seed: 1 },
      aiBoxes: [],
      visibleSortedUserBoxes: [
        {
          id: "islands",
          cls: "car",
          source: "manual",
          conf: 1,
          x: 0,
          y: 0,
          w: 1,
          h: 1,
          multiPolygon,
        },
      ],
      excludedIds: new Set(),
    });
    expect(packed.triVertexCount).toBe(0);
    expect(packed.segCount).toBeGreaterThanOrEqual(4);
    expect(packed.segCount).toBeLessThanOrEqual(128 * 4);
    expect(packer.pickExactAtNormalizedPoint(0.025, 0, 2048, 2048, 1)?.annotationId).toBe(
      "islands",
    );
    expect(packer.pickExactAtNormalizedPoint(0.025, 0.025, 2048, 2048, 1)).toBeNull();
  });

  it("recompiles only mutated slots on single-annotation edit and declutters dense viewport labels", () => {
    const packer = new IncrementalVectorScenePacker();
    const makePoly = (idx: number, offset = 0): Annotation => {
      const col = idx % 20;
      const row = Math.floor(idx / 20);
      const bx = 0.02 + col * 0.048 + offset;
      const by = 0.02 + row * 0.048;
      return {
        id: `ann-${idx}`,
        cls: idx % 2 === 0 ? "car" : "person",
        source: "manual",
        conf: 1,
        x: bx,
        y: by,
        w: 0.035,
        h: 0.035,
        z_order: idx,
        polygon: [
          [bx, by],
          [bx + 0.035, by],
          [bx + 0.035, by + 0.035],
          [bx + 0.018, by + 0.022],
          [bx, by + 0.035],
        ],
      };
    };

    const boxes: Annotation[] = Array.from({ length: 300 }, (_, i) => makePoly(i));
    const first = packer.packImageScene({
      imgW: 3840,
      imgH: 2160,
      visual: DEFAULT_ANNOTATION_VISUAL,
      fadedOpacity: 0.35,
      objectColorState: { mode: "class", seed: 1 },
      aiBoxes: [],
      visibleSortedUserBoxes: boxes,
      excludedIds: new Set(),
    });
    expect(first.shapeCount).toBe(300);
    expect(first.recompiledShapeCount).toBe(300);
    expect(first.reusedShapeCount).toBe(0);

    const updatedBoxes = boxes.slice();
    updatedBoxes[142] = makePoly(142, 0.004);
    const second = packer.packImageScene({
      imgW: 3840,
      imgH: 2160,
      visual: DEFAULT_ANNOTATION_VISUAL,
      fadedOpacity: 0.35,
      objectColorState: { mode: "class", seed: 1 },
      aiBoxes: [],
      visibleSortedUserBoxes: updatedBoxes,
      excludedIds: new Set(),
    });
    expect(second.shapeCount).toBe(300);
    expect(second.recompiledShapeCount).toBe(1);
    expect(second.reusedShapeCount).toBe(299);
    expect(second.revision).toBeGreaterThan(first.revision);

    const decluttered = selectDeclutteredLabels({
      candidates: second.candidateLabels,
      imgW: 3840,
      imgH: 2160,
      panX: 0,
      panY: 0,
      scale: 0.35,
      canvasWidth: 1280,
      canvasHeight: 720,
      maxLabels: 64,
      hoveredId: "ann-12",
    });
    expect(decluttered.length).toBeLessThanOrEqual(64);
    expect(decluttered[0]?.id).toBe("ann-12");
  });

  it("preserves exact bit-for-bit parity between SparseMaskTileStore packedBits, alpha, and compare codes", async () => {
    const width = 512;
    const height = 512;
    const baseAlpha = new Uint8Array(width * height);
    const baseRle = encodeCocoRle(baseAlpha, width, height);

    const stubBackend: SparseMaskTileBackend = {
      registerSession: vi.fn(),
      releaseSession: vi.fn(),
      decodeTile: vi.fn(async (sessionId, sha256, rect) => ({
        sessionId,
        sha256,
        rect,
        alpha: new Uint8Array(rect.width * rect.height),
      })),
      mergeTiles: vi.fn(),
      morphologyRoi: vi.fn(),
    };

    const store = new SparseMaskTileStore({
      sessionId: "sess-pr3",
      sha256: "sha-pr3",
      baseRle,
      backend: stubBackend,
    });

    await store.brush({
      cx: 150,
      cy: 165,
      radius: 34,
      value: 255,
      shape: "circle",
    });
    await store.lasso(
      [
        [200, 140],
        [310, 150],
        [290, 270],
        [190, 260],
      ],
      255,
    );
    await store.brush({
      cx: 165,
      cy: 170,
      radius: 12,
      value: 0,
      shape: "circle",
    });

    const tiles = store.getRenderableTiles();
    expect(tiles.length).toBeGreaterThan(0);

    let totalSetBits = 0;
    for (const tile of tiles) {
      expect(tile.packedBits).toBeInstanceOf(Uint8Array);
      const pixelCount = tile.width * tile.height;
      const fromBits = packBitBytesToU32Words(tile.packedBits!, pixelCount);
      const fromAlpha = packAlphaBytesToU32Words(tile.alpha);
      expect(fromBits.length).toBe(fromAlpha.length);

      for (let i = 0; i < pixelCount; i += 1) {
        const expected = tile.alpha[i] !== 0;
        if (expected) totalSetBits += 1;
        expect(readPackedMaskBitOracle(fromBits, 0, i)).toBe(expected);
        expect(readPackedMaskBitOracle(fromAlpha, 0, i)).toBe(expected);
      }
    }
    expect(totalSetBits).toBeGreaterThan(1500);
    store.dispose();

    const compareCodes = new Uint8Array(259);
    for (let i = 0; i < compareCodes.length; i += 1) {
      compareCodes[i] = (i * 7 + 3) & 3;
    }
    const compareWords = packCompareCodesToU32Words(compareCodes);
    for (let i = 0; i < compareCodes.length; i += 1) {
      expect(readPackedCompareCodeOracle(compareWords, 0, i)).toBe(compareCodes[i]);
    }
  });

  it("maps r32uint pick IDs accurately across overlapping z_order shapes, masks, and Konva-promoted exclusions", async () => {
    const maskPacker = new IncrementalBitMaskPacker();
    const vecPacker = new IncrementalVectorScenePacker();

    const maskCropAlpha = new Uint8Array(100 * 100).fill(255);
    const masks = maskPacker.packMaskScene({
      imgW: 1000,
      imgH: 1000,
      visual: DEFAULT_ANNOTATION_VISUAL,
      fadedOpacity: 0.35,
      objectColorState: { mode: "class", seed: 1 },
      annotationMaskRecords: [
        {
          id: "mask-under",
          source: "annotation",
          cacheKey: "mask-under:v1",
          image: {} as CanvasImageSource,
          preview: false,
          sourceWidth: 1000,
          sourceHeight: 1000,
          bounds: { x: 0.2, y: 0.2, w: 0.1, h: 0.1 },
          crop: { x: 200, y: 200, width: 100, height: 100, alpha: maskCropAlpha },
          area: 10000,
          componentCount: 1,
          holeCount: 0,
          boundaryPixelCount: 400,
          zOrder: 0,
          selected: false,
        },
      ],
      visibleUserBoxById: new Map<string, Annotation>([
        [
          "mask-under",
          {
            id: "mask-under",
            cls: "road",
            source: "manual",
            conf: 1,
            x: 0.2,
            y: 0.2,
            w: 0.1,
            h: 0.1,
          },
        ],
      ]),
      excludedIds: new Set(),
      startingDrawRank: 0,
      startingPickId: 1,
    });

    const userShapes: Annotation[] = [
      {
        id: "poly-low",
        cls: "building",
        source: "manual",
        conf: 1,
        x: 0.15,
        y: 0.15,
        w: 0.3,
        h: 0.3,
        z_order: 1,
        polygon: [
          [0.15, 0.15],
          [0.45, 0.15],
          [0.45, 0.45],
          [0.15, 0.45],
        ],
      },
      {
        id: "poly-top",
        cls: "car",
        source: "manual",
        conf: 1,
        x: 0.22,
        y: 0.22,
        w: 0.12,
        h: 0.12,
        z_order: 5,
        polygon: [
          [0.22, 0.22],
          [0.34, 0.22],
          [0.34, 0.34],
          [0.22, 0.34],
        ],
      },
      {
        id: "poly-selected-in-konva",
        cls: "bus",
        source: "manual",
        conf: 1,
        x: 0.2,
        y: 0.2,
        w: 0.2,
        h: 0.2,
        z_order: 99,
        polygon: [
          [0.2, 0.2],
          [0.4, 0.2],
          [0.4, 0.4],
          [0.2, 0.4],
        ],
      },
    ];

    const vectors = vecPacker.packImageScene({
      imgW: 1000,
      imgH: 1000,
      visual: DEFAULT_ANNOTATION_VISUAL,
      fadedOpacity: 0.35,
      objectColorState: { mode: "class", seed: 1 },
      aiBoxes: [],
      visibleSortedUserBoxes: userShapes,
      excludedIds: new Set(["poly-selected-in-konva"]),
      startingDrawRank: masks.nextDrawRank,
      startingPickId: masks.nextPickId,
    });

    let simulatedGpuPickOut = vectors.pickIdToAnnotationId.indexOf("poly-top");
    expect(simulatedGpuPickOut).toBeGreaterThan(0);
    const readbackArray = new Uint32Array([simulatedGpuPickOut]);

    const coordinator = createWorkbenchMediaBudget({ deviceMemory: 8 });
    const env = createMockGpuEnvironment();
    const richDevice = {
      ...env.mockDevice,
      createBuffer: vi.fn((desc: GPUBufferDescriptor) => ({
        size: desc.size,
        destroy: vi.fn(),
        mapAsync: vi.fn(async () => undefined),
        getMappedRange: vi.fn(() => readbackArray.buffer),
        unmap: vi.fn(),
      })),
      createShaderModule: vi.fn(() => ({})),
      createBindGroupLayout: vi.fn(() => ({})),
      createPipelineLayout: vi.fn(() => ({})),
      createRenderPipeline: vi.fn(() => ({})),
      createBindGroup: vi.fn(() => ({})),
      createCommandEncoder: vi.fn(() => ({
        beginRenderPass: vi.fn(() => ({
          setPipeline: vi.fn(),
          setBindGroup: vi.fn(),
          draw: vi.fn(),
          end: vi.fn(),
        })),
        copyTextureToBuffer: vi.fn(),
        finish: vi.fn(() => ({})),
      })),
    } as unknown as GPUDevice;

    const runtime = new WorkbenchGpuRuntime({
      coordinator,
      gpu: {
        requestAdapter: async () =>
          ({
            ...env.mockAdapter,
            requestDevice: async () => richDevice,
          }) as unknown as GPUAdapter,
        getPreferredCanvasFormat: () => "rgba8unorm",
      },
    });

    const session = await runtime.acquireSession();
    expect(session).not.toBeNull();

    const pass = new VectorMaskGpuPass(runtime, session!);
    pass.syncScene({
      masks,
      vectors,
      imageWidth: 1000,
      imageHeight: 1000,
    });

    const picker = new GpuR32UintPicker(runtime, session!);
    const viewport = {
      canvasWidth: 1000,
      canvasHeight: 1000,
      dpr: 1,
      panX: 0,
      panY: 0,
      scale: 1,
    };

    const gpuPick = await picker.pickAtScreenPoint(pass, viewport, 250, 250);
    expect(gpuPick.source).toBe("r32uint-gpu");
    expect(gpuPick.annotationId).toBe("poly-top");

    const cachedHit = picker.pickImmediateForPointerEvent({
      cssX: 250.5,
      cssY: 250.5,
      normX: 0.2505,
      normY: 0.2505,
      imgW: 1000,
      imgH: 1000,
      scale: 1,
      vectorPacker: vecPacker,
      maskPacker,
    });
    expect(cachedHit.source).toBe("cached-hover");
    expect(cachedHit.annotationId).toBe("poly-top");

    const syncTopHit = picker.pickImmediateForPointerEvent({
      cssX: 280,
      cssY: 280,
      normX: 0.28,
      normY: 0.28,
      imgW: 1000,
      imgH: 1000,
      scale: 1,
      vectorPacker: vecPacker,
      maskPacker,
    });
    expect(syncTopHit.source).toBe("packed-table-sync");
    expect(syncTopHit.annotationId).toBe("poly-top");

    const syncLowHit = picker.pickImmediateForPointerEvent({
      cssX: 400,
      cssY: 400,
      normX: 0.4,
      normY: 0.4,
      imgW: 1000,
      imgH: 1000,
      scale: 1,
      vectorPacker: vecPacker,
      maskPacker,
    });
    expect(syncLowHit.annotationId).toBe("poly-low");

    simulatedGpuPickOut = masks.pickIdToAnnotationId.indexOf("mask-under");
    readbackArray[0] = simulatedGpuPickOut;
    const maskGpuPick = await picker.pickAtScreenPoint(pass, viewport, 205, 205);
    expect(maskGpuPick.annotationId).toBe("mask-under");

    expect(runtime.getStatus(true).gpuVectorShapeCount).toBe(2);
    expect(runtime.getStatus(true).gpuMaskTileCount).toBe(1);

    picker.dispose();
    pass.dispose();
    expect(runtime.getStatus(true).gpuVectorShapeCount).toBe(0);
    expect(runtime.getStatus(true).gpuMaskTileCount).toBe(0);
    runtime.dispose();
    coordinator.dispose();
  });
});

describe("PR-4 3D quantized octree LOD, frustum/SSE priority, and cuboidFitCompute", () => {
  it("parses aap-pointcloud-lod/v1 manifests at the boundary and quantizes aap-pcnode-packed-v1 under 1 mm error", () => {
    expect(parsePointCloudLodManifestV1(null)).toBeNull();
    expect(parsePointCloudLodManifestV1({ schema_version: "wrong" })).toBeNull();

    const validManifest = parsePointCloudLodManifestV1({
      schema_version: "aap-pointcloud-lod/v1",
      generation: 1,
      source_fingerprint: "sha256:pr4-test",
      total_points: 10000,
      axis_convention: "ego_x_forward",
      bounds: { min: [-15, -15, -2], max: [15, 15, 10] },
      attributes: ["xyz", "intensity", "rgb"],
      node_format: "aap-pcnode-packed-v1",
      chunk_file: {
        content_id: "cid-1",
        sha256: "sha256-chunk",
        size_bytes: 120000,
      },
      nodes: [
        {
          id: "r",
          parent: null,
          depth: 0,
          point_count: 10000,
          spacing: 0.25,
          bounds: [-15, -15, -2, 15, 15, 10],
          byte_offset: 0,
          byte_length: 100000,
        },
      ],
    });
    expect(validManifest).not.toBeNull();
    expect(validManifest?.attributes).toEqual(["xyz", "intensity", "rgb"]);
    expect(d.sizeOf(OctreeUnpackUniformsSchema)).toBe(128);
    expect(OCTREE_UNPACK_CULL_WGSL).toContain("fn csUnpackAndCullOctreeNode");

    const pointCount = 10_000;
    const nodeBounds = [-15, -15, -2, 15, 15, 10] as const;
    const positions = new Float32Array(pointCount * 3);
    const intensities = new Float32Array(pointCount);
    const nativeRgb = new Float32Array(pointCount * 3);

    let seed = 0x51f2a9c3;
    const nextRand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0xffffffff;
    };

    for (let i = 0; i < pointCount; i += 1) {
      const i3 = i * 3;
      positions[i3] = -15 + nextRand() * 30;
      positions[i3 + 1] = -15 + nextRand() * 30;
      positions[i3 + 2] = -2 + nextRand() * 12;
      intensities[i] = nextRand();
      nativeRgb[i3] = nextRand();
      nativeRgb[i3 + 1] = nextRand();
      nativeRgb[i3 + 2] = nextRand();
    }

    const packed = encodePackedOctreeNodeV1({
      positions,
      bounds: nodeBounds,
      intensities,
      nativeRgb,
    });
    expect(packed.byteLength).toBe(pointCount * 10);

    const decoded = decodePackedOctreeNodeV1(
      packed,
      { point_count: pointCount, bounds: nodeBounds },
      ["xyz", "intensity", "rgb"],
      { zMin: -2, zMax: 10 },
    );
    expect(decoded.pointCount).toBe(pointCount);

    let maxCoordErrorM = 0;
    let maxEuclideanErrorM = 0;
    for (let i = 0; i < pointCount; i += 1) {
      const i3 = i * 3;
      const dx = Math.abs(decoded.positions[i3] - positions[i3]);
      const dy = Math.abs(decoded.positions[i3 + 1] - positions[i3 + 1]);
      const dz = Math.abs(decoded.positions[i3 + 2] - positions[i3 + 2]);
      maxCoordErrorM = Math.max(maxCoordErrorM, dx, dy, dz);
      maxEuclideanErrorM = Math.max(maxEuclideanErrorM, Math.hypot(dx, dy, dz));
      expect(Math.abs((decoded.intensities?.[i] ?? 0) - intensities[i])).toBeLessThanOrEqual(
        0.51 / 255,
      );
    }

    expect(maxCoordErrorM).toBeLessThan(0.0005);
    expect(maxEuclideanErrorM).toBeLessThan(0.001);
  });

  it("culls off-frustum octree nodes and prioritizes TriView leaf nodes + SSE within AutoPointBudgetController", () => {
    const manifest = parsePointCloudLodManifestV1({
      schema_version: "aap-pointcloud-lod/v1",
      generation: 1,
      source_fingerprint: "sha256:octree-priority",
      total_points: 1_600_000,
      axis_convention: "ego_x_forward",
      bounds: { min: [-120, -120, -4], max: [120, 120, 24] },
      attributes: ["xyz"],
      node_format: "aap-pcnode-packed-v1",
      chunk_file: { content_id: "c", sha256: "s", size_bytes: 9_600_000 },
      nodes: [
        {
          id: "r",
          parent: null,
          depth: 0,
          point_count: 100_000,
          spacing: 0.8,
          bounds: [-120, -120, -4, 120, 120, 24],
          byte_offset: 0,
          byte_length: 600_000,
        },
        {
          id: "near-front",
          parent: "r",
          depth: 1,
          point_count: 250_000,
          spacing: 0.35,
          bounds: [8, -12, -2, 28, 12, 8],
          byte_offset: 600_000,
          byte_length: 1_500_000,
        },
        {
          id: "far-front",
          parent: "r",
          depth: 1,
          point_count: 250_000,
          spacing: 0.35,
          bounds: [75, -15, -2, 105, 15, 8],
          byte_offset: 2_100_000,
          byte_length: 1_500_000,
        },
        {
          id: "behind-camera",
          parent: "r",
          depth: 1,
          point_count: 350_000,
          spacing: 0.35,
          bounds: [-90, -20, -2, -45, 20, 8],
          byte_offset: 3_600_000,
          byte_length: 2_100_000,
        },
        {
          id: "triview-leaf",
          parent: "far-front",
          depth: 2,
          point_count: 200_000,
          spacing: 0.12,
          bounds: [80, -4, -1, 88, 4, 3],
          byte_offset: 5_700_000,
          byte_length: 1_200_000,
        },
      ],
    })!;

    const cam = new THREE.PerspectiveCamera(50, 16 / 10, 0.5, 300);
    cam.position.set(0, 0, 2);
    cam.up.set(0, 0, 1);
    cam.lookAt(40, 0, 1);
    cam.updateMatrixWorld(true);
    cam.updateProjectionMatrix();
    const vp = new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);

    const budgetCtrl = new AutoPointBudgetController();
    budgetCtrl.setConfig({ mode: "manual", manualBudget: 620_000 });
    budgetCtrl.setTotalPoints(manifest.total_points);
    const activeBudget = budgetCtrl.getActiveDrawCount();
    expect(activeBudget).toBe(620_000);

    const selection = selectOctreeLodNodes({
      manifest,
      viewProjMatrix: new Float32Array(vp.elements),
      cameraPosition: [0, 0, 2],
      viewportHeightPx: 800,
      projScaleY: cam.projectionMatrix.elements[5],
      pointBudget: activeBudget,
      triViewBox: {
        center: [84, 0, 1],
        size: [4.6, 2.0, 1.8],
        margin: 1.5,
      },
    });

    const ids = selection.selectedNodes.map((n) => n.id);
    expect(ids[0]).toBe("r");
    expect(ids).toContain("triview-leaf");
    expect(ids).toContain("near-front");
    expect(ids).not.toContain("behind-camera");
    expect(selection.triViewLeafIds.has("triview-leaf")).toBe(true);
    expect(selection.totalSelectedPoints).toBeLessThanOrEqual(activeBudget);
    expect(ids.indexOf("triview-leaf")).toBeLessThan(ids.indexOf("near-front"));
  });

  it("matches CPU autofit (fitSize, fitBottom, fitSizeAndBottom) and 3D depth-gated brush oracle", () => {
    expect(d.sizeOf(CuboidFitUniformsSchema)).toBe(112);
    expect(d.sizeOf(Brush3dUniformsSchema)).toBe(160);
    expect(CUBOID_FIT_COMPUTE_WGSL).toContain("fn csReduceObbPass1");
    expect(CUBOID_FIT_COMPUTE_WGSL).toContain("fn csDeriveFittedBox");
    expect(CUBOID_FIT_COMPUTE_WGSL).toContain("fn csReduceBottomPass2");
    expect(BRUSH_3D_MASK_COMPUTE_WGSL).toContain("fn csSelectPointMaskDisc");

    const sampleFloats = [-124.75, -3.125, -0.0001, 0, 0.0001, 2.5, 98.375];
    const encoded = sampleFloats.map(floatToSortableUint);
    for (let i = 1; i < encoded.length; i += 1) {
      expect(encoded[i]).toBeGreaterThan(encoded[i - 1]);
    }
    for (let i = 0; i < sampleFloats.length; i += 1) {
      expect(sortableUintToFloat(encoded[i])).toBeCloseTo(sampleFloats[i], 5);
    }

    const totalPts = 4000;
    const positions = new Float32Array(totalPts * 3);
    const yaw = 0.42;
    const cosY = Math.cos(yaw);
    const sinY = Math.sin(yaw);
    for (let i = 0; i < totalPts; i += 1) {
      const i3 = i * 3;
      if (i < 1200) {
        const lx = -1.7 + (i % 40) * (3.1 / 39);
        const ly = -0.75 + (Math.floor(i / 40) % 15) * (1.6 / 14);
        const lz = -0.65 + Math.floor(i / 600) * 1.15;
        positions[i3] = 12.4 + cosY * lx - sinY * ly;
        positions[i3 + 1] = -4.2 + sinY * lx + cosY * ly;
        positions[i3 + 2] = 0.85 + lz;
      } else {
        positions[i3] = -40 + (i % 80);
        positions[i3 + 1] = -35 + Math.floor(i / 80);
        positions[i3 + 2] = -1.8;
      }
    }

    const loosePsr = {
      center: [12.1, -4.0, 1.0] as const,
      size: [6.2, 3.4, 3.0] as const,
      rotation: [0.04, -0.03, yaw] as const,
    };

    const refSize = fitSize(positions, loosePsr, 0.05);
    const refBottom = fitBottom(positions, loosePsr);
    const refBoth = fitSizeAndBottom(positions, loosePsr, 0.05);

    const cmpSize = fitCuboidLimitsCpuFallback(positions, loosePsr, "size", { padding: 0.05 });
    const cmpBottom = fitCuboidLimitsCpuFallback(positions, loosePsr, "bottom");
    const cmpBoth = fitCuboidLimitsCpuFallback(positions, loosePsr, "size_and_bottom", {
      padding: 0.05,
    });

    for (let a = 0; a < 3; a += 1) {
      expect(cmpSize.psr.center[a]).toBeCloseTo(refSize.center[a], 6);
      expect(cmpSize.psr.size[a]).toBeCloseTo(refSize.size[a], 6);
      expect(cmpBottom.psr.center[a]).toBeCloseTo(refBottom.center[a], 6);
      expect(cmpBoth.psr.center[a]).toBeCloseTo(refBoth.center[a], 6);
      expect(cmpBoth.psr.size[a]).toBeCloseTo(refBoth.size[a], 6);
    }

    const cam = new THREE.PerspectiveCamera(48, 1.6, 0.2, 200);
    cam.position.set(0, -14, 4);
    cam.up.set(0, 0, 1);
    cam.lookAt(12.4, -4.2, 0.85);
    cam.updateMatrixWorld(true);
    cam.updateProjectionMatrix();
    const vp = new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);

    const gated = selectPointMaskInScreenDiscCpu(positions, {
      discCenterNdc: [0, 0],
      discRadiusNdc: [0.25, 0.25],
      viewProjMatrix: new Float32Array(vp.elements),
      cameraPosition: [0, -14, 4],
      pointIndexStride: 2,
      filter: {
        hideGround: true,
        groundFloorZ: -0.5,
        zSliceEnabled: false,
        zMin: -5,
        zMax: 10,
        aoiBox: null,
        depthGate: { enabled: true, minDepthM: 5, maxDepthM: 25 },
      },
    });
    expect(gated.pointIndices.length).toBeGreaterThan(200);
    expect(gated.pointIndices.every((idx) => idx % 2 === 0 && idx < 1200 * 2)).toBe(true);
  });

  it("tracks 3D point-cloud VRAM reservations in WorkbenchGpuRuntime and reclaims to 0 on dispose", () => {
    const coordinator = createWorkbenchMediaBudget({ deviceMemory: 8 });
    const runtime = new WorkbenchGpuRuntime({ coordinator, gpu: null });

    const cloud = runtime.registerBuffers("point-cloud");
    cloud.sync({ kind: "point-cloud", bytes: 96 * 1024 * 1024, nodes: 5, points: 2_400_000 });
    const activeStatus = runtime.getStatus(true);
    expect(activeStatus.pointCloudVramBytes).toBe(96 * 1024 * 1024);
    expect(activeStatus.allocatedVramBytes).toBe(96 * 1024 * 1024);
    expect(activeStatus.octreeActiveNodeCount).toBe(5);
    expect(activeStatus.octreeActivePointCount).toBe(2_400_000);

    const left = runtime.registerBuffers();
    const right = runtime.registerBuffers();
    left.sync({ kind: "vectors", bytes: 256, shapes: 2, tiles: 4 });
    right.sync({ kind: "vectors", bytes: 1024, shapes: 3, tiles: 5 });
    expect(runtime.getStatus(true)).toMatchObject({
      allocatedVramBytes: activeStatus.allocatedVramBytes + 1280,
      gpuVectorShapeCount: 5,
      gpuMaskTileCount: 9,
    });
    left.dispose();
    expect(runtime.getStatus(true).gpuVectorShapeCount).toBe(3);
    runtime.simulateDeviceLossForTesting();
    expect(runtime.getStatus(true).allocatedVramBytes).toBe(activeStatus.allocatedVramBytes);
    cloud.dispose();
    expect(runtime.getStatus(true).pointCloudVramBytes).toBe(0);
    expect(runtime.getStatus(true).allocatedVramBytes).toBe(0);

    void GpuCuboidFitCompute;
    runtime.dispose();
    coordinator.dispose();
  });
});

describe("Direct external-video CLAHE and merged panning overlay pass", () => {
  it("streams non-retained external-video CLAHE directly without allocating full-frame base textures", async () => {
    class MockVideoFrame {
      readonly close = vi.fn();
    }
    const prevVideoFrame = (globalThis as { VideoFrame?: unknown }).VideoFrame;
    (globalThis as { VideoFrame?: unknown }).VideoFrame = MockVideoFrame;

    const env = createMockGpuEnvironment();
    const allocatedTextureSizes: Array<[number, number]> = [];
    const computeDispatches: [number, number, number][] = [];
    const renderPassCount = { count: 0 };
    const createTexture = vi.fn((desc: GPUTextureDescriptor) => {
      if (Array.isArray(desc.size) && desc.size.length >= 2) {
        allocatedTextureSizes.push([Number(desc.size[0]), Number(desc.size[1])]);
      }
      return {
        usage: desc.usage,
        createView: () => ({}),
        destroy: vi.fn(),
      };
    });
    const device = {
      ...env.mockDevice,
      createTexture,
      createBindGroup: vi.fn((desc: GPUBindGroupDescriptor) => desc),
      importExternalTexture: vi.fn(() => ({ kind: "external-tex" })),
      createBuffer: (desc: GPUBufferDescriptor) => ({
        size: desc.size,
        destroy: vi.fn(),
        mapAsync: async () => undefined,
        getMappedRange: () => new ArrayBuffer(desc.size),
        unmap: vi.fn(),
      }),
      createSampler: vi.fn(() => ({})),
      createShaderModule: vi.fn(() => ({})),
      createBindGroupLayout: vi.fn(() => ({})),
      createPipelineLayout: vi.fn(() => ({})),
      createRenderPipeline: vi.fn(() => ({})),
      createComputePipeline: vi.fn(() => ({})),
      createCommandEncoder: () => ({
        beginComputePass: () => ({
          setPipeline: vi.fn(),
          setBindGroup: vi.fn(),
          dispatchWorkgroups: (x: number, y = 1, z = 1) => computeDispatches.push([x, y, z]),
          end: vi.fn(),
        }),
        beginRenderPass: () => {
          renderPassCount.count += 1;
          return { setPipeline: vi.fn(), setBindGroup: vi.fn(), draw: vi.fn(), end: vi.fn() };
        },
        copyTextureToBuffer: vi.fn(),
        finish: vi.fn(() => ({})),
      }),
    } as unknown as GPUDevice;

    const coordinator = createWorkbenchMediaBudget({ deviceMemory: 8 });
    const runtime = new WorkbenchGpuRuntime({
      coordinator,
      gpu: {
        requestAdapter: async () => ({ ...env.mockAdapter, requestDevice: async () => device }),
        getPreferredCanvasFormat: () => "rgba8unorm",
      },
    });
    const session = await runtime.acquireSession();
    if (!session) throw new Error("Expected a WebGPU test session");
    const canvas = document.createElement("canvas");
    const surfaceTexture = createTexture({ size: [1920, 1080], format: "rgba8unorm", usage: 0 });
    vi.spyOn(canvas, "getContext").mockReturnValue({
      configure: vi.fn(),
      getCurrentTexture: () => surfaceTexture,
    } as unknown as GPUCanvasContext);

    const renderer = new WebGpuClaheSurfaceRenderer(runtime, session, canvas);
    try {
      allocatedTextureSizes.length = 0;
      const vramBefore = runtime.getStatus(true).allocatedVramBytes;
      const vf = new MockVideoFrame();
      const claheOn = {
        brightness: 0,
        contrast: 1,
        gamma: 1,
        invert: false,
        clahe: { enabled: true, clipLimit: 2.5, tilesX: 8, tilesY: 8 },
        rawCssFilter: "",
      };

      expect(
        renderer.renderFrame({
          sourceIdentity: "video-1080",
          viewport: { canvasWidth: 1920, canvasHeight: 1080, dpr: 1, panX: 0, panY: 0, scale: 1 },
          baseImage: null,
          externalVideo: {
            source: vf as unknown as VideoFrame,
            width: 1920,
            height: 1080,
            frameToken: 1,
            closeSourceAfterSubmit: true,
          },
          imageWidth: 1920,
          imageHeight: 1080,
          tiles: [],
          smoothing: true,
          enhanceParams: claheOn,
        }),
      ).toBe(true);

      expect(vf.close).toHaveBeenCalledTimes(1);
      expect(runtime.getStatus(true).allocatedVramBytes).toBe(vramBefore);
      expect(allocatedTextureSizes).not.toContainEqual([1920, 1080]);
      expect(computeDispatches.length).toBeGreaterThanOrEqual(2);
      expect(renderPassCount.count).toBe(1);
      expect(await renderer.readbackLastFrameRgba()).toBeNull();

      const liveVideoEl = { videoWidth: 3840, videoHeight: 2160 } as HTMLVideoElement;
      expect(
        renderer.renderFrame({
          sourceIdentity: "video-4k-live",
          viewport: { canvasWidth: 1280, canvasHeight: 720, dpr: 1, panX: 16, panY: 8, scale: 0.3 },
          baseImage: null,
          externalVideo: {
            source: liveVideoEl,
            width: 3840,
            height: 2160,
            frameToken: 2,
            retainFrame: false,
          },
          imageWidth: 3840,
          imageHeight: 2160,
          tiles: [],
          smoothing: true,
          enhanceParams: claheOn,
        }),
      ).toBe(true);
      expect(allocatedTextureSizes).not.toContainEqual([3840, 2160]);
      expect(await renderer.readbackLastFrameRgba()).toMatchObject({ width: 1280, height: 720 });
    } finally {
      renderer.dispose();
      runtime.dispose();
      coordinator.dispose();
      (globalThis as { VideoFrame?: unknown }).VideoFrame = prevVideoFrame;
    }
  });

  it("merges vector overlay into the present render pass and skips redundant quad uploads while panning", async () => {
    const env = createMockGpuEnvironment();
    let renderPassOpens = 0;
    let drawCalls = 0;
    const storageWrites: number[] = [];
    const createBindGroup = vi.fn((desc: GPUBindGroupDescriptor) => desc);
    const writeBuffer = vi.fn(
      (buf: GPUBuffer, _offset: number, _data: unknown, _s?: number, size?: number) => {
        if (((buf as { usage?: number }).usage ?? 0) & GPU_BUFFER_USAGE.STORAGE) {
          storageWrites.push(size ?? 0);
        }
      },
    );
    const device = {
      ...env.mockDevice,
      queue: { ...env.mockDevice.queue, writeBuffer },
      createTexture: vi.fn((desc: GPUTextureDescriptor) => ({
        usage: desc.usage,
        createView: () => ({ desc }),
        destroy: vi.fn(),
      })),
      createBindGroup,
      createBuffer: (desc: GPUBufferDescriptor) => ({
        size: desc.size,
        usage: desc.usage,
        destroy: vi.fn(),
        mapAsync: async () => undefined,
        getMappedRange: () => new ArrayBuffer(desc.size),
        unmap: vi.fn(),
      }),
      createSampler: vi.fn(() => ({})),
      createShaderModule: vi.fn(() => ({})),
      createBindGroupLayout: vi.fn(() => ({})),
      createPipelineLayout: vi.fn(() => ({})),
      createRenderPipeline: vi.fn(() => ({})),
      createComputePipeline: vi.fn(() => ({})),
      createRenderBundleEncoder: vi.fn(() => ({
        setPipeline: vi.fn(),
        setBindGroup: vi.fn(),
        setVertexBuffer: vi.fn(),
        draw: vi.fn(),
        finish: vi.fn(() => ({})),
      })),
      createCommandEncoder: () => ({
        beginComputePass: () => ({
          setPipeline: vi.fn(),
          setBindGroup: vi.fn(),
          dispatchWorkgroups: vi.fn(),
          end: vi.fn(),
        }),
        beginRenderPass: () => {
          renderPassOpens += 1;
          return {
            setPipeline: vi.fn(),
            setBindGroup: vi.fn(),
            setVertexBuffer: vi.fn(),
            executeBundles: vi.fn(),
            draw: () => {
              drawCalls += 1;
            },
            end: vi.fn(),
          };
        },
        finish: vi.fn(() => ({})),
      }),
    } as unknown as GPUDevice;

    const coordinator = createWorkbenchMediaBudget({ deviceMemory: 8 });
    const runtime = new WorkbenchGpuRuntime({
      coordinator,
      gpu: {
        requestAdapter: async () => ({ ...env.mockAdapter, requestDevice: async () => device }),
        getPreferredCanvasFormat: () => "rgba8unorm",
      },
    });
    const session = await runtime.acquireSession();
    if (!session) throw new Error("Expected a WebGPU test session");

    const canvas = document.createElement("canvas");
    const surfaceTexture = device.createTexture({
      size: [640, 480],
      format: "rgba8unorm",
      usage: GPU_TEXTURE_USAGE.RENDER_ATTACHMENT,
    });
    vi.spyOn(canvas, "getContext").mockReturnValue({
      configure: vi.fn(),
      getCurrentTexture: () => surfaceTexture,
    } as unknown as GPUCanvasContext);

    const renderer = new WebGpuClaheSurfaceRenderer(runtime, session, canvas);
    const vecPass = new VectorMaskGpuPass(runtime, session);
    const packer = new IncrementalVectorScenePacker();
    const vectors = packer.packImageScene({
      imgW: 512,
      imgH: 512,
      visual: DEFAULT_ANNOTATION_VISUAL,
      fadedOpacity: 0.3,
      objectColorState: { mode: "class", seed: 1 },
      aiBoxes: [],
      visibleSortedUserBoxes: [
        { id: "b1", cls: "car", source: "manual", conf: 1, x: 0.1, y: 0.1, w: 0.3, h: 0.3 },
      ],
      excludedIds: new Set(),
    });
    vecPass.syncScene({ masks: null, vectors, imageWidth: 512, imageHeight: 512 });

    const tileCanvas = document.createElement("canvas");
    tileCanvas.width = tileCanvas.height = 512;
    const tiles: GpuTileDrawEntry[] = [
      {
        key: "t0",
        image: tileCanvas,
        decodedWidth: 512,
        decodedHeight: 512,
        crop: { x: 0, y: 0, width: 512, height: 512 },
        world: { x: 0, y: 0, width: 512, height: 512 },
      },
    ];
    const baseReq = {
      sourceIdentity: "pan-scene",
      baseImage: null,
      imageWidth: 512,
      imageHeight: 512,
      tiles,
      smoothing: true,
      enhanceParams: {
        brightness: 0,
        contrast: 1,
        gamma: 1,
        invert: false,
        clahe: DEFAULT_CLAHE_PARAMS,
        rawCssFilter: "",
      },
      vectorMaskOverlay: vecPass,
    };

    try {
      storageWrites.length = 0;
      expect(
        renderer.renderFrame({
          ...baseReq,
          viewport: { canvasWidth: 640, canvasHeight: 480, dpr: 1, panX: 0, panY: 0, scale: 1 },
        }),
      ).toBe(true);
      expect(renderPassOpens).toBe(2);
      expect(drawCalls).toBeGreaterThanOrEqual(2);
      expect(storageWrites.length).toBeGreaterThan(0);

      const bindGroupsAfterFirstFrame = createBindGroup.mock.calls.length;
      renderPassOpens = 0;
      storageWrites.length = 0;

      expect(
        renderer.renderFrame({
          ...baseReq,
          viewport: { canvasWidth: 640, canvasHeight: 480, dpr: 1, panX: 25, panY: -10, scale: 1 },
        }),
      ).toBe(true);
      expect(renderPassOpens).toBe(2);
      expect(storageWrites).toHaveLength(0);
      expect(createBindGroup.mock.calls.length).toBe(bindGroupsAfterFirstFrame);
    } finally {
      vecPass.dispose();
      renderer.dispose();
      runtime.dispose();
      coordinator.dispose();
    }
  });

  it("re-uploads equal-dimension ImageBitmap instances for the same sourceIdentity while preserving retainBaseTexture fast path", async () => {
    const env = createMockGpuEnvironment();
    const copyExternalImageToTexture = vi.fn();
    const device = {
      ...env.mockDevice,
      queue: {
        ...env.mockDevice.queue,
        copyExternalImageToTexture,
        writeBuffer: vi.fn(),
        submit: vi.fn(),
        onSubmittedWorkDone: vi.fn(async () => undefined),
      },
      createTexture: vi.fn((desc: GPUTextureDescriptor) => ({
        usage: desc.usage,
        createView: () => ({ desc }),
        destroy: vi.fn(),
      })),
      createBindGroup: vi.fn((desc: GPUBindGroupDescriptor) => desc),
      createBuffer: (desc: GPUBufferDescriptor) => ({
        size: desc.size,
        usage: desc.usage,
        destroy: vi.fn(),
        mapAsync: async () => undefined,
        getMappedRange: () => new ArrayBuffer(desc.size),
        unmap: vi.fn(),
      }),
      createSampler: vi.fn(() => ({})),
      createShaderModule: vi.fn(() => ({})),
      createBindGroupLayout: vi.fn(() => ({})),
      createPipelineLayout: vi.fn(() => ({})),
      createRenderPipeline: vi.fn(() => ({})),
      createComputePipeline: vi.fn(() => ({})),
      createCommandEncoder: () => ({
        beginComputePass: () => ({
          setPipeline: vi.fn(),
          setBindGroup: vi.fn(),
          dispatchWorkgroups: vi.fn(),
          end: vi.fn(),
        }),
        beginRenderPass: () => ({
          setPipeline: vi.fn(),
          setBindGroup: vi.fn(),
          draw: vi.fn(),
          end: vi.fn(),
        }),
        finish: vi.fn(() => ({})),
      }),
    } as unknown as GPUDevice;
    const coordinator = createWorkbenchMediaBudget({ deviceMemory: 8 });
    const runtime = new WorkbenchGpuRuntime({
      coordinator,
      gpu: {
        requestAdapter: async () => ({ ...env.mockAdapter, requestDevice: async () => device }),
        getPreferredCanvasFormat: () => "rgba8unorm",
      },
    });
    const session = await runtime.acquireSession();
    if (!session) throw new Error("Expected a WebGPU test session");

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

    const canvas = document.createElement("canvas");
    const surfaceTexture = device.createTexture({
      size: [640, 360],
      format: "rgba8unorm",
      usage: GPU_TEXTURE_USAGE.RENDER_ATTACHMENT,
    });
    vi.spyOn(canvas, "getContext").mockReturnValue({
      configure: vi.fn(),
      getCurrentTexture: () => surfaceTexture,
    } as unknown as GPUCanvasContext);

    const renderer = new WebGpuClaheSurfaceRenderer(runtime, session, canvas);
    const frame1 = new FakeImageBitmap(640, 360) as unknown as ImageBitmap;
    const frame2 = new FakeImageBitmap(640, 360) as unknown as ImageBitmap;
    const baseReq = {
      sourceIdentity: "video-task-1",
      viewport: { canvasWidth: 640, canvasHeight: 360, dpr: 1, panX: 0, panY: 0, scale: 1 },
      imageWidth: 640,
      imageHeight: 360,
      tiles: [] as GpuTileDrawEntry[],
      smoothing: true,
      enhanceParams: {
        brightness: 0,
        contrast: 1,
        gamma: 1,
        invert: false,
        clahe: DEFAULT_CLAHE_PARAMS,
        rawCssFilter: "",
      },
    };

    try {
      expect(
        renderer.renderFrame({
          ...baseReq,
          baseImage: frame1,
          baseImageKey: "video-task-1::g1::f1",
        }),
      ).toBe(true);
      expect(copyExternalImageToTexture).toHaveBeenCalledTimes(1);
      expect(copyExternalImageToTexture.mock.calls[0]?.[0]).toMatchObject({ source: frame1 });

      expect(
        renderer.renderFrame({
          ...baseReq,
          baseImage: frame2,
          baseImageKey: "video-task-1::g2::f2",
        }),
      ).toBe(true);
      expect(copyExternalImageToTexture).toHaveBeenCalledTimes(2);
      expect(copyExternalImageToTexture.mock.calls[1]?.[0]).toMatchObject({ source: frame2 });

      expect(
        renderer.renderFrame({
          ...baseReq,
          baseImage: null,
          baseImageKey: "video-task-1::g2::f2",
          retainBaseTexture: true,
          viewport: { canvasWidth: 640, canvasHeight: 360, dpr: 1, panX: 20, panY: 10, scale: 1.5 },
        }),
      ).toBe(true);
      expect(copyExternalImageToTexture).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
      renderer.dispose();
      runtime.dispose();
      coordinator.dispose();
    }
  });
});
