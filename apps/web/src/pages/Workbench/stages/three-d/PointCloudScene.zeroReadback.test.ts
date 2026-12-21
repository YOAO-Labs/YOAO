import * as THREE from "three";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { fitCuboidLimitsCpuFallback, floatToSortableUint } from "../../engine-gpu/cuboidFitCompute";
import {
  decodePackedOctreeNodeV1,
  encodePackedOctreeNodeV1,
  type AapPointCloudLodManifestV1,
} from "../../engine-gpu/octreeCullCompute";
import {
  getWorkbenchGpuRuntime,
  resetWorkbenchGpuRuntimeForTests,
  type WorkbenchGpuReadySession,
} from "../../engine-gpu/runtime";
import { GPU_BUFFER_USAGE } from "../../engine-gpu/schemas";
import type { PointCloudRendererSurface } from "./rendering/pointCloudRenderer";

const mockCreatePointCloudRenderer = vi.fn<() => Promise<PointCloudRendererSurface>>();

vi.mock("./rendering/pointCloudRenderer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./rendering/pointCloudRenderer")>();
  return {
    ...actual,
    createPointCloudRenderer: (...args: unknown[]) => mockCreatePointCloudRenderer(...(args as [])),
  };
});

import { PointCloudScene } from "./PointCloudScene";

interface TrackedGpuBuffer {
  readonly label: string;
  readonly size: number;
  readonly usage: number;
  readonly data: Uint8Array;
  destroyed: boolean;
  mapState: GPUBufferMapState;
  mapAsyncCalls: number;
  getMappedRange(offset?: number, size?: number): ArrayBuffer;
  mapAsync(): Promise<void>;
  unmap(): void;
  destroy(): void;
}

function createZeroReadbackWebGpuHarness() {
  const createdBuffers: TrackedGpuBuffer[] = [];
  const copyCalls: Array<{
    source: TrackedGpuBuffer;
    destination: TrackedGpuBuffer;
    size: number;
  }> = [];
  let lastFitUniform: Record<string, unknown> | null = null;
  let totalMapAsyncCalls = 0;

  const makeBuffer = (desc: GPUBufferDescriptor): GPUBuffer => {
    const raw = new ArrayBuffer(desc.size);
    const rec: TrackedGpuBuffer = {
      label: desc.label ?? "",
      size: desc.size,
      usage: desc.usage,
      data: new Uint8Array(raw),
      destroyed: false,
      mapState: "unmapped",
      mapAsyncCalls: 0,
      getMappedRange(offset = 0, size = desc.size - offset) {
        return raw.slice(offset, offset + size);
      },
      async mapAsync() {
        rec.mapAsyncCalls += 1;
        totalMapAsyncCalls += 1;
        rec.mapState = "mapped";
      },
      unmap() {
        rec.mapState = "unmapped";
      },
      destroy() {
        rec.destroyed = true;
      },
    };
    createdBuffers.push(rec);
    return rec as unknown as GPUBuffer;
  };

  const device = {
    limits: {
      maxStorageBufferBindingSize: 134_217_728,
      maxBufferSize: 268_435_456,
    },
    features: new Set<string>(["core-features-and-limits"]),
    createBuffer: vi.fn((desc: GPUBufferDescriptor) => makeBuffer(desc)),
    createBindGroupLayout: vi.fn((desc: GPUBindGroupLayoutDescriptor) => ({ label: desc.label })),
    createPipelineLayout: vi.fn((desc: GPUPipelineLayoutDescriptor) => ({ desc })),
    createShaderModule: vi.fn((desc: GPUShaderModuleDescriptor) => ({ label: desc.label })),
    createComputePipeline: vi.fn((desc: GPUComputePipelineDescriptor) => ({
      entryPoint: desc.compute.entryPoint,
    })),
    createBindGroup: vi.fn((desc: GPUBindGroupDescriptor) => {
      const entries = new Map<number, TrackedGpuBuffer>();
      for (const entry of desc.entries) {
        const res = entry.resource as { buffer?: TrackedGpuBuffer };
        if (res.buffer) entries.set(entry.binding, res.buffer);
      }
      return { entries } as unknown as GPUBindGroup;
    }),
    createCommandEncoder: vi.fn(() => {
      const ops: Array<
        | { kind: "dispatch"; entryPoint: string; bg: { entries: Map<number, TrackedGpuBuffer> } }
        | {
            kind: "copy";
            source: TrackedGpuBuffer;
            sourceOffset: number;
            destination: TrackedGpuBuffer;
            destinationOffset: number;
            size: number;
          }
      > = [];
      return {
        beginComputePass: vi.fn(() => {
          let entryPoint = "";
          let activeBg: { entries: Map<number, TrackedGpuBuffer> } | null = null;
          return {
            setPipeline: vi.fn((p: { entryPoint: string }) => {
              entryPoint = p.entryPoint;
            }),
            setBindGroup: vi.fn((_i: number, bg: { entries: Map<number, TrackedGpuBuffer> }) => {
              activeBg = bg;
            }),
            dispatchWorkgroups: vi.fn(() => {
              if (activeBg) ops.push({ kind: "dispatch", entryPoint, bg: activeBg });
            }),
            end: vi.fn(),
          };
        }),
        copyBufferToBuffer: vi.fn(
          (
            src: TrackedGpuBuffer,
            srcOff: number,
            dst: TrackedGpuBuffer,
            dstOff: number,
            size: number,
          ) => {
            copyCalls.push({ source: src, destination: dst, size });
            ops.push({
              kind: "copy",
              source: src,
              sourceOffset: srcOff,
              destination: dst,
              destinationOffset: dstOff,
              size,
            });
          },
        ),
        finish: vi.fn(() => ({ ops })),
      };
    }),
    queue: {
      writeBuffer: vi.fn(
        (
          buffer: TrackedGpuBuffer,
          bufferOffset: number,
          data: ArrayBuffer | ArrayBufferView,
          dataOffset = 0,
          size?: number,
        ) => {
          const src = ArrayBuffer.isView(data)
            ? new Uint8Array(
                data.buffer,
                data.byteOffset + dataOffset,
                size ?? data.byteLength - dataOffset,
              )
            : new Uint8Array(data, dataOffset, size ?? data.byteLength - dataOffset);
          buffer.data.set(src, bufferOffset);
        },
      ),
      submit: vi.fn(
        (
          cmds: Array<{
            ops?: Array<
              | {
                  kind: "dispatch";
                  entryPoint: string;
                  bg: { entries: Map<number, TrackedGpuBuffer> };
                }
              | {
                  kind: "copy";
                  source: TrackedGpuBuffer;
                  sourceOffset: number;
                  destination: TrackedGpuBuffer;
                  destinationOffset: number;
                  size: number;
                }
            >;
          }>,
        ) => {
          for (const cb of cmds) {
            for (const step of cb.ops ?? []) {
              if (step.kind === "copy") {
                step.destination.data.set(
                  step.source.data.subarray(step.sourceOffset, step.sourceOffset + step.size),
                  step.destinationOffset,
                );
                continue;
              }
              if (step.entryPoint === "csReduceObbPass1" && lastFitUniform) {
                const posBuf = step.bg.entries.get(1);
                const atomicsBuf = step.bg.entries.get(2);
                if (!posBuf || !atomicsBuf) continue;
                const posF32 = new Float32Array(
                  posBuf.data.buffer,
                  posBuf.data.byteOffset,
                  posBuf.data.byteLength / 4,
                );
                const pointCount = Number(lastFitUniform.pointCount ?? 0);
                const center = lastFitUniform.center as { x: number; y: number; z: number };
                const half = lastFitUniform.halfSize as { x: number; y: number; z: number };
                const r0 = lastFitUniform.rotRow0 as { x: number; y: number; z: number };
                const r1 = lastFitUniform.rotRow1 as { x: number; y: number; z: number };
                const r2 = lastFitUniform.rotRow2 as { x: number; y: number; z: number };
                let count = 0;
                let minLx = Infinity;
                let maxLx = -Infinity;
                let minLy = Infinity;
                let maxLy = -Infinity;
                let minLz = Infinity;
                let maxLz = -Infinity;
                let minWz = Infinity;
                for (let i = 0; i < pointCount; i += 1) {
                  const px = posF32[i * 4];
                  const py = posF32[i * 4 + 1];
                  const pz = posF32[i * 4 + 2];
                  const dx = px - center.x;
                  const dy = py - center.y;
                  const dz = pz - center.z;
                  const lx = r0.x * dx + r0.y * dy + r0.z * dz;
                  const ly = r1.x * dx + r1.y * dy + r1.z * dz;
                  const lz = r2.x * dx + r2.y * dy + r2.z * dz;
                  if (Math.abs(lx) <= half.x && Math.abs(ly) <= half.y && Math.abs(lz) <= half.z) {
                    count += 1;
                    minLx = Math.min(minLx, lx);
                    maxLx = Math.max(maxLx, lx);
                    minLy = Math.min(minLy, ly);
                    maxLy = Math.max(maxLy, ly);
                    minLz = Math.min(minLz, lz);
                    maxLz = Math.max(maxLz, lz);
                    minWz = Math.min(minWz, pz);
                  }
                }
                const words = new Uint32Array(
                  atomicsBuf.data.buffer,
                  atomicsBuf.data.byteOffset,
                  12,
                );
                words[0] = count;
                if (count > 0) {
                  words[1] = floatToSortableUint(minLx);
                  words[2] = floatToSortableUint(maxLx);
                  words[3] = floatToSortableUint(minLy);
                  words[4] = floatToSortableUint(maxLy);
                  words[5] = floatToSortableUint(minLz);
                  words[6] = floatToSortableUint(maxLz);
                  words[7] = floatToSortableUint(minWz);
                  words[8] = count;
                  words[9] = floatToSortableUint(minWz);
                }
              } else if (step.entryPoint === "csUnpackOctreeNodeDirect") {
                const uniformBuf = step.bg.entries.get(0);
                const packedBuf = step.bg.entries.get(1);
                const outPosBuf = step.bg.entries.get(3);
                const outColBuf = step.bg.entries.get(4);
                if (!uniformBuf || !packedBuf || !outPosBuf || !outColBuf) continue;
                const uf32 = new Float32Array(
                  uniformBuf.data.buffer,
                  uniformBuf.data.byteOffset,
                  16,
                );
                const uu32 = new Uint32Array(
                  uniformBuf.data.buffer,
                  uniformBuf.data.byteOffset,
                  16,
                );
                const pointCount = uu32[3];
                const flags = uu32[7];
                const outputOffset = uu32[11];
                const maxOutPoints = uu32[14];
                const bounds: [number, number, number, number, number, number] = [
                  uf32[0],
                  uf32[1],
                  uf32[2],
                  uf32[0] + uf32[4],
                  uf32[1] + uf32[5],
                  uf32[2] + uf32[6],
                ];
                const hasRgb = (flags & 2) !== 0;
                const preferRgb = (flags & 16) !== 0;
                const attrs = hasRgb ? (["xyz", "rgb"] as const) : (["xyz"] as const);
                const zMin = uf32[12];
                const invZSpan = uf32[13];
                const zMax = invZSpan > 0 ? zMin + 1 / invZSpan : zMin;
                const decoded = decodePackedOctreeNodeV1(
                  packedBuf.data,
                  { point_count: pointCount, bounds },
                  attrs,
                  { zMin, zMax },
                );
                const outPosF32 = new Float32Array(
                  outPosBuf.data.buffer,
                  outPosBuf.data.byteOffset,
                  outPosBuf.data.byteLength / 4,
                );
                const outColF32 = new Float32Array(
                  outColBuf.data.buffer,
                  outColBuf.data.byteOffset,
                  outColBuf.data.byteLength / 4,
                );
                const srcColors =
                  preferRgb && decoded.nativeRgb ? decoded.nativeRgb : decoded.heightColors;
                for (let i = 0; i < decoded.pointCount && outputOffset + i < maxOutPoints; i += 1) {
                  const slot = outputOffset + i;
                  outPosF32[slot * 4] = decoded.positions[i * 3];
                  outPosF32[slot * 4 + 1] = decoded.positions[i * 3 + 1];
                  outPosF32[slot * 4 + 2] = decoded.positions[i * 3 + 2];
                  outPosF32[slot * 4 + 3] = 1;
                  outColF32[slot * 4] = srcColors[i * 3];
                  outColF32[slot * 4 + 1] = srcColors[i * 3 + 1];
                  outColF32[slot * 4 + 2] = srcColors[i * 3 + 2];
                  outColF32[slot * 4 + 3] = 1;
                }
              }
            }
          }
        },
      ),
    },
    destroy: vi.fn(),
  };

  const root = {
    createUniform: vi.fn(() => {
      const buf = makeBuffer({
        label: "zero-readback-uniform",
        size: 256,
        usage: GPU_BUFFER_USAGE.UNIFORM | GPU_BUFFER_USAGE.COPY_DST,
      });
      return {
        buffer: buf,
        write: vi.fn((val: Record<string, unknown>) => {
          lastFitUniform = val;
        }),
      };
    }),
    unwrap: vi.fn((b: GPUBuffer) => b),
  };

  const session: WorkbenchGpuReadySession = {
    generation: 1,
    workbenchId: "zero-readback-wb",
    domain: "3d-multimodal",
    root: root as unknown as WorkbenchGpuReadySession["root"],
    device: device as unknown as GPUDevice,
    adapterInfo: {
      vendor: "nvidia",
      architecture: "ampere",
      device: "rtx-3090",
      description: "RTX 3090",
      isFallbackAdapter: false,
    },
    hasTimestampQuery: false,
    hasCoreFeaturesAndLimits: true,
    negotiatedFeatures: ["core-features-and-limits"],
    preferredFormat: "bgra8unorm",
  };

  const backendMap = new WeakMap<object, { buffer?: GPUBuffer }>();
  let currentRenderTarget: THREE.RenderTarget | null = null;
  const surface: PointCloudRendererSurface = {
    renderer: {
      domElement: document.createElement("canvas"),
      autoClear: false,
      setPixelRatio: vi.fn(),
      setSize: vi.fn(),
      setClearColor: vi.fn(),
      setScissorTest: vi.fn(),
      setScissor: vi.fn(),
      setViewport: vi.fn(),
      getRenderTarget: vi.fn(() => currentRenderTarget),
      setRenderTarget: vi.fn((rt: THREE.RenderTarget | null) => {
        currentRenderTarget = rt;
      }),
      readRenderTargetPixelsAsync: vi.fn(
        async (_rt: THREE.RenderTarget, _x: number, _y: number, w: number, h: number) =>
          new Uint8Array(w * h * 4),
      ),
      clearDepth: vi.fn(),
      clear: vi.fn(),
      compileAsync: vi.fn(async () => undefined),
      render: vi.fn(),
      dispose: vi.fn(),
      backend: {
        isWebGPUBackend: true,
        device: device as unknown as GPUDevice,
        get(attr: object) {
          let entry = backendMap.get(attr);
          if (!entry) {
            entry = {};
            backendMap.set(attr, entry);
          }
          return entry;
        },
        delete(attr: object) {
          backendMap.delete(attr);
        },
      },
    } as unknown as PointCloudRendererSurface["renderer"],
    status: {
      requestedMode: "webgpu",
      actualBackend: "webgpu",
      initMs: 1,
      fallbackReason: null,
      sessionGeneration: 1,
      sharedDevice: true,
      msaaSamples: 4,
    },
  };

  return {
    session,
    surface,
    createdBuffers,
    copyCalls,
    getTotalMapAsyncCalls: () => totalMapAsyncCalls,
  };
}

function makeContainer(): HTMLDivElement {
  const el = document.createElement("div");
  Object.defineProperty(el, "clientWidth", { value: 800, configurable: true });
  Object.defineProperty(el, "clientHeight", { value: 600, configurable: true });
  vi.spyOn(el, "getBoundingClientRect").mockReturnValue({
    left: 0,
    top: 0,
    width: 800,
    height: 600,
    right: 800,
    bottom: 600,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  });
  return el;
}

function makeMultiNodeOctreeFixture() {
  const rootBounds: [number, number, number, number, number, number] = [-10, -10, 0, 10, 10, 5];
  const leftBounds: [number, number, number, number, number, number] = [-9, -3, 0, -3, 3, 4];
  const rightBounds: [number, number, number, number, number, number] = [3, -3, 0, 9, 3, 4];

  const rootPositions = new Float32Array([0, 0, 1.0, -1, 0.5, 1.5, 1, -0.5, 2.0, 0.2, -0.2, 1.2]);
  const leftPositions = new Float32Array([
    -6, 0, 1.2, -5.5, 0.5, 1.8, -6.5, -0.5, 2.1, -5.2, 0.2, 1.6,
  ]);
  const rightPositions = new Float32Array([
    6, 0, 1.4, 5.5, 0.4, 2.0, 6.4, -0.4, 2.3, 5.8, 0.1, 1.7,
  ]);
  const rootRgb = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 1, 1, 0]);
  const leftRgb = new Float32Array([0, 1, 1, 1, 0, 1, 0.5, 0.5, 1, 0.2, 0.8, 0.3]);
  const rightRgb = new Float32Array([0.9, 0.4, 0.1, 0.3, 0.7, 0.9, 0.8, 0.2, 0.5, 0.4, 0.9, 0.6]);

  const rootBytes = encodePackedOctreeNodeV1({
    bounds: rootBounds,
    positions: rootPositions,
    nativeRgb: rootRgb,
  });
  const leftBytes = encodePackedOctreeNodeV1({
    bounds: leftBounds,
    positions: leftPositions,
    nativeRgb: leftRgb,
  });
  const rightBytes = encodePackedOctreeNodeV1({
    bounds: rightBounds,
    positions: rightPositions,
    nativeRgb: rightRgb,
  });

  const combined = new Uint8Array(
    rootBytes.byteLength + leftBytes.byteLength + rightBytes.byteLength,
  );
  combined.set(rootBytes, 0);
  combined.set(leftBytes, rootBytes.byteLength);
  combined.set(rightBytes, rootBytes.byteLength + leftBytes.byteLength);

  const manifest: AapPointCloudLodManifestV1 = {
    schema_version: "aap-pointcloud-lod/v1",
    generation: 1,
    source_fingerprint: "octree-zero-readback",
    total_points: 12,
    axis_convention: "iso_8855",
    bounds: { min: [-10, -10, 0], max: [10, 10, 5] },
    attributes: ["xyz", "rgb"],
    node_format: "aap-pcnode-packed-v1",
    chunk_file: {
      content_id: "zr-content",
      sha256: "zr-sha",
      size_bytes: combined.byteLength,
      url: "/zr.bin",
    },
    nodes: [
      {
        id: "root",
        parent: null,
        depth: 0,
        point_count: 4,
        spacing: 2.0,
        bounds: rootBounds,
        byte_offset: 0,
        byte_length: rootBytes.byteLength,
      },
      {
        id: "left",
        parent: "root",
        depth: 1,
        point_count: 4,
        spacing: 1.0,
        bounds: leftBounds,
        byte_offset: rootBytes.byteLength,
        byte_length: leftBytes.byteLength,
      },
      {
        id: "right",
        parent: "root",
        depth: 1,
        point_count: 4,
        spacing: 1.0,
        bounds: rightBounds,
        byte_offset: rootBytes.byteLength + leftBytes.byteLength,
        byte_length: rightBytes.byteLength,
      },
    ],
  };

  const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
    const headers = init?.headers as Record<string, string> | undefined;
    const range = headers?.Range ?? headers?.range ?? "";
    const match = /^bytes=(\d+)-(\d+)$/.exec(range);
    const start = match ? Number(match[1]) : 0;
    const end = match ? Number(match[2]) : combined.byteLength - 1;
    return new Response(combined.subarray(start, end + 1), {
      status: 206,
      headers: {
        "Content-Range": `bytes ${start}-${end}/${combined.byteLength}`,
      },
    });
  });

  return { manifest, fetchImpl };
}

describe("U1b-3 Zero-readback GPU octree unpack, lazy CPU materialization, and strict readback counters", () => {
  let harness: ReturnType<typeof createZeroReadbackWebGpuHarness>;

  beforeEach(() => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    harness = createZeroReadbackWebGpuHarness();
    resetWorkbenchGpuRuntimeForTests();
    const runtime = getWorkbenchGpuRuntime();
    vi.spyOn(runtime, "getActiveSession").mockReturnValue(harness.session);
    vi.spyOn(runtime, "acquireSession").mockResolvedValue(harness.session);
    vi.spyOn(runtime, "isCurrentSession").mockImplementation((s) => s === harness.session);
    mockCreatePointCloudRenderer.mockResolvedValue(harness.surface);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    mockCreatePointCloudRenderer.mockReset();
    resetWorkbenchGpuRuntimeForTests();
  });

  it("executes root load, pan, rotate, viewport refinements, and GPU cuboid fit with 0 normal mapAsync readbacks and 0 eager CPU materialization", async () => {
    const { manifest, fetchImpl } = makeMultiNodeOctreeFixture();
    const scene = await PointCloudScene.create(makeContainer(), { rendererMode: "webgpu" });
    try {
      const rootStats = await scene.loadOctreeLodManifest(manifest, { fetchImpl });
      expect(rootStats.unpackBackend).toBe("webgpu");
      expect(rootStats.renderedPoints).toBe(4);
      expect(scene.isCpuPointDataMaterialized()).toBe(false);
      expect(harness.getTotalMapAsyncCalls()).toBe(0);
      expect(harness.createdBuffers.some((b) => b.label.startsWith("octree-readback-"))).toBe(
        false,
      );

      const initialBuffers = scene.getSharedPositionGpuBuffers();
      expect(initialBuffers.ownerBuffer).not.toBeNull();
      expect(initialBuffers.ownerColorBuffer).not.toBeNull();
      expect(initialBuffers.renderBuffer).toBe(initialBuffers.ownerBuffer);
      expect(initialBuffers.renderColorBuffer).toBe(initialBuffers.ownerColorBuffer);

      scene.applyViewState({
        position: [-6, -5, 2],
        target: [-6, 0, 1.5],
        up: [0, 0, 1],
        mode: "orbit",
      });
      const leftRefine = await scene.refineOctreeLodForCurrentView();
      expect(leftRefine?.unpackBackend).toBe("webgpu");
      expect(leftRefine?.renderedPoints).toBe(8);
      expect(scene.isCpuPointDataMaterialized()).toBe(false);
      expect(harness.getTotalMapAsyncCalls()).toBe(0);

      scene.applyViewState({
        position: [6, -5, 2],
        target: [6, 0, 1.5],
        up: [0, 0, 1],
        mode: "orbit",
      });
      const rightRefine = await scene.refineOctreeLodForCurrentView();
      expect(rightRefine?.unpackBackend).toBe("webgpu");
      expect(rightRefine?.renderedPoints).toBe(8);
      expect(scene.isCpuPointDataMaterialized()).toBe(false);
      expect(harness.getTotalMapAsyncCalls()).toBe(0);

      const afterRefineBuffers = scene.getSharedPositionGpuBuffers();
      expect(afterRefineBuffers.ownerBuffer).toBe(initialBuffers.ownerBuffer);
      expect(afterRefineBuffers.ownerColorBuffer).toBe(initialBuffers.ownerColorBuffer);
      expect(afterRefineBuffers.renderBuffer).toBe(initialBuffers.ownerBuffer);
      expect(afterRefineBuffers.renderColorBuffer).toBe(initialBuffers.ownerColorBuffer);

      const box = {
        center: [6, 0, 1.8] as [number, number, number],
        size: [4, 4, 4] as [number, number, number],
        rotation: [0, 0, 0] as [number, number, number],
      };
      const gpuFit = await scene.fitCuboidLimitsAsync(box, "size", { padding: 0.05 });
      expect(gpuFit?.backend).toBe("webgpu");
      expect(scene.isCpuPointDataMaterialized()).toBe(false);
      expect(scene.getSharedPositionGpuBuffers().computeBuffer).toBe(initialBuffers.ownerBuffer);
      expect(scene.getSharedPositionGpuBuffers().computeCpuUploadCount).toBe(0);

      expect(scene.getReadbackCounters()).toEqual({
        normalRefinementReadbackCount: 0,
        toolExplicitReadbackCount: 1,
        diagnosticReadbackCount: 0,
        recoveryCpuRebuildCount: 0,
        directGpuUnpackCount: 3,
        cpuMaterializationCount: 0,
      });

      const mapAsyncBeforeLazyCpu = harness.getTotalMapAsyncCalls();
      const cpuPositions = scene.getPointPositions()!;
      expect(cpuPositions.length).toBe(24);
      expect(scene.isCpuPointDataMaterialized()).toBe(true);
      expect(harness.getTotalMapAsyncCalls()).toBe(mapAsyncBeforeLazyCpu);
      expect(scene.getReadbackCounters().cpuMaterializationCount).toBe(1);

      const cachedAgain = scene.getPointPositions()!;
      expect(cachedAgain).toBeInstanceOf(Float32Array);
      expect(scene.getReadbackCounters().cpuMaterializationCount).toBe(1);

      const ownerPosRec = initialBuffers.ownerBuffer as unknown as TrackedGpuBuffer;
      const gpuPosF32 = new Float32Array(
        ownerPosRec.data.buffer,
        ownerPosRec.data.byteOffset,
        8 * 4,
      );
      for (let i = 0; i < 8; i += 1) {
        expect(cpuPositions[i * 3]).toBeCloseTo(gpuPosF32[i * 4], 4);
        expect(cpuPositions[i * 3 + 1]).toBeCloseTo(gpuPosF32[i * 4 + 1], 4);
        expect(cpuPositions[i * 3 + 2]).toBeCloseTo(gpuPosF32[i * 4 + 2], 4);
      }

      const cpuFitRef = fitCuboidLimitsCpuFallback(cpuPositions, box, "size", { padding: 0.05 });
      for (let axis = 0; axis < 3; axis += 1) {
        expect(gpuFit!.psr.center[axis]).toBeCloseTo(cpuFitRef.psr.center[axis], 5);
        expect(gpuFit!.psr.size[axis]).toBeCloseTo(cpuFitRef.psr.size[axis], 5);
      }
    } finally {
      scene.dispose();
    }
    expect(getWorkbenchGpuRuntime().getStatus(true).pointCloudVramBytes).toBe(0);
  });

  it("keeps normalRefinement, toolExplicit, diagnostic, and recoveryCpuRebuild counters strictly separated and supports color modes, clipping, and lazy pick/tri-view", async () => {
    const { manifest, fetchImpl } = makeMultiNodeOctreeFixture();
    const scene = await PointCloudScene.create(makeContainer(), { rendererMode: "webgpu" });
    try {
      await scene.loadOctreeLodManifest(manifest, { fetchImpl });
      expect(scene.isCpuPointDataMaterialized()).toBe(false);

      scene.setCameraTextureColorAdjust({ contrast: 1.2, brightness: 0.05, gamma: 1.1 });
      scene.setElevationFilter({
        hideGround: true,
        groundOffset: 0.2,
        zSliceEnabled: true,
        zMin: 0.5,
        zMax: 3.5,
      });
      expect(scene.isCpuPointDataMaterialized()).toBe(false);

      const offscreen = await scene.renderOffscreenReadbackRgba({ width: 64, height: 64 });
      expect(offscreen?.data.length).toBe(64 * 64 * 4);
      expect(scene.getReadbackCounters()).toEqual({
        normalRefinementReadbackCount: 0,
        toolExplicitReadbackCount: 0,
        diagnosticReadbackCount: 1,
        recoveryCpuRebuildCount: 0,
        directGpuUnpackCount: 1,
        cpuMaterializationCount: 0,
      });

      scene.applyViewState({
        position: [0, 0, 8],
        target: [0, 0, 1],
        up: [0, 1, 0],
        mode: "orbit",
      });
      const hit = scene.pickPoint(400, 300);
      expect(hit).not.toBeNull();
      expect(hit!.pointIndex).toBeNull();
      expect(scene.isCpuPointDataMaterialized()).toBe(true);
      expect(scene.getReadbackCounters().cpuMaterializationCount).toBe(1);
      expect(scene.getReadbackCounters().normalRefinementReadbackCount).toBe(0);

      expect(scene.setBaseColorMode("native_rgb")).toBe(true);
      expect(scene.getBaseColors()?.length).toBe(12);

      scene.setTriViewActive(true);
      const projected = scene.selectPointsInScreenRect(0, 0, 800, 600);
      expect(projected).not.toBeNull();
      expect(projected!.length).toBeGreaterThan(0);

      const runtime = getWorkbenchGpuRuntime();
      vi.spyOn(runtime, "getActiveSession").mockReturnValue(null);
      vi.spyOn(runtime, "acquireSession").mockResolvedValue(null);
      vi.spyOn(runtime, "isCurrentSession").mockReturnValue(false);
      const recovered = await scene.recoverFromDeviceLoss("test-counter-separation");
      expect(recovered.kind).toBe("ready");

      expect(scene.getReadbackCounters()).toEqual({
        normalRefinementReadbackCount: 0,
        toolExplicitReadbackCount: 0,
        diagnosticReadbackCount: 1,
        recoveryCpuRebuildCount: 1,
        directGpuUnpackCount: 1,
        cpuMaterializationCount: 1,
      });
    } finally {
      scene.dispose();
    }
    expect(getWorkbenchGpuRuntime().getStatus(true).pointCloudVramBytes).toBe(0);
  });

  it("bounds octree recovery packedNodes to active nodes and rebinds tri-view when lazy materialization replaces attributes", async () => {
    const { manifest, fetchImpl } = makeMultiNodeOctreeFixture();
    const scene = await PointCloudScene.create(makeContainer(), { rendererMode: "webgpu" });
    try {
      await scene.loadOctreeLodManifest(manifest, { fetchImpl });
      scene.setTriViewActive(true);
      expect(scene.isCpuPointDataMaterialized()).toBe(true);

      const internals = scene as unknown as {
        triViewPass: {
          geometryGeneration: number;
        };
      };
      const initialTriViewGen = internals.triViewPass.geometryGeneration;
      expect(scene.getPointPositions()?.length).toBe(12);

      scene.applyViewState({
        position: [-6, -5, 2],
        target: [-6, 0, 1.5],
        up: [0, 0, 1],
        mode: "orbit",
      });
      const leftRefine = await scene.refineOctreeLodForCurrentView();
      expect(leftRefine?.renderedPoints).toBe(8);
      const leftDescriptor = scene.getRecoveryDescriptor();
      expect(leftDescriptor?.kind).toBe("octree");
      if (leftDescriptor?.kind === "octree") {
        const leftIds = new Set(leftDescriptor.activeNodes.map((n) => n.id));
        expect(new Set(leftDescriptor.packedNodes.keys())).toEqual(leftIds);
      }

      const materialized = scene.getPointPositions();
      expect(materialized?.length).toBe(24);
      expect(internals.triViewPass.geometryGeneration).toBeGreaterThan(initialTriViewGen);

      scene.applyViewState({
        position: [6, -5, 2],
        target: [6, 0, 1.5],
        up: [0, 0, 1],
        mode: "orbit",
      });
      const rightRefine = await scene.refineOctreeLodForCurrentView();
      expect(rightRefine?.renderedPoints).toBe(8);
      const rightDescriptor = scene.getRecoveryDescriptor();
      expect(rightDescriptor?.kind).toBe("octree");
      if (rightDescriptor?.kind === "octree") {
        const rightIds = new Set(rightDescriptor.activeNodes.map((n) => n.id));
        expect(new Set(rightDescriptor.packedNodes.keys())).toEqual(rightIds);
        expect(rightDescriptor.packedNodes.size).toBe(rightIds.size);
      }
    } finally {
      scene.dispose();
    }
    expect(getWorkbenchGpuRuntime().getStatus(true).pointCloudVramBytes).toBe(0);
  });
});
