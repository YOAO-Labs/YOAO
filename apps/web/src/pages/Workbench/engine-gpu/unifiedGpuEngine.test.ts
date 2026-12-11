import type { Annotation } from "@/types";
import { act, renderHook } from "@testing-library/react";
import * as d from "typegpu/data";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_ANNOTATION_VISUAL } from "../stage/annotationVisual";
import { collectOuterRings } from "../stage/shared/geometry/evenOddFill";
import { encodeCocoRle } from "../stage/shared/geometry/maskRle";
import {
  SparseMaskTileStore,
  type SparseMaskTileBackend,
} from "../stage/shared/sparseMaskTileStore";
import { createWorkbenchMediaBudget } from "../stage/shared/workbenchMediaBudget";
import {
  CLAHE_COMPUTE_AND_PRESENT_WGSL,
  RASTER_NORMALIZE_WGSL,
  TILE_COMPOSITE_WGSL,
} from "./clahePipeline";
import { GpuR32UintPicker } from "./gpuPicker";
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
