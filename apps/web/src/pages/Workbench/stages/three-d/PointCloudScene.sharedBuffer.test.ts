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
const mockLoadTimedDecodedPointCloudFrame = vi.fn();

vi.mock("./rendering/pointCloudRenderer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./rendering/pointCloudRenderer")>();
  return {
    ...actual,
    createPointCloudRenderer: (...args: unknown[]) => mockCreatePointCloudRenderer(...(args as [])),
  };
});

vi.mock("./pointCloudAssetCache", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./pointCloudAssetCache")>();
  return {
    ...actual,
    loadTimedDecodedPointCloudFrame: (...args: unknown[]) =>
      mockLoadTimedDecodedPointCloudFrame(...args),
  };
});

import { PointCloudScene } from "./PointCloudScene";

interface FakeBuffer {
  readonly label: string;
  readonly size: number;
  readonly usage: number;
  readonly data: Uint8Array;
  destroyed: boolean;
  mapState: GPUBufferMapState;
  getMappedRange(offset?: number, size?: number): ArrayBuffer;
  mapAsync(): Promise<void>;
  unmap(): void;
  destroy(): void;
}

function createSharedSceneWebGpuHarness() {
  const createdBuffers: FakeBuffer[] = [];
  const copyCalls: Array<{ source: FakeBuffer; destination: FakeBuffer; size: number }> = [];
  let lastFitUniform: Record<string, unknown> | null = null;

  const makeBuffer = (desc: GPUBufferDescriptor): GPUBuffer => {
    const raw = new ArrayBuffer(desc.size);
    const rec: FakeBuffer = {
      label: desc.label ?? "",
      size: desc.size,
      usage: desc.usage,
      data: new Uint8Array(raw),
      destroyed: false,
      mapState: "unmapped",
      getMappedRange(offset = 0, size = desc.size - offset) {
        return raw.slice(offset, offset + size);
      },
      async mapAsync() {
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
      const entries = new Map<number, FakeBuffer>();
      for (const entry of desc.entries) {
        const res = entry.resource as { buffer?: FakeBuffer };
        if (res.buffer) entries.set(entry.binding, res.buffer);
      }
      return { entries } as unknown as GPUBindGroup;
    }),
    createCommandEncoder: vi.fn(() => {
      const ops: Array<
        | { kind: "dispatch"; entryPoint: string; bg: { entries: Map<number, FakeBuffer> } }
        | {
            kind: "copy";
            source: FakeBuffer;
            sourceOffset: number;
            destination: FakeBuffer;
            destinationOffset: number;
            size: number;
          }
      > = [];
      return {
        beginComputePass: vi.fn(() => {
          let entryPoint = "";
          let activeBg: { entries: Map<number, FakeBuffer> } | null = null;
          return {
            setPipeline: vi.fn((p: { entryPoint: string }) => {
              entryPoint = p.entryPoint;
            }),
            setBindGroup: vi.fn((_i: number, bg: { entries: Map<number, FakeBuffer> }) => {
              activeBg = bg;
            }),
            dispatchWorkgroups: vi.fn(() => {
              if (activeBg) ops.push({ kind: "dispatch", entryPoint, bg: activeBg });
            }),
            end: vi.fn(),
          };
        }),
        copyBufferToBuffer: vi.fn(
          (src: FakeBuffer, srcOff: number, dst: FakeBuffer, dstOff: number, size: number) => {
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
          buffer: FakeBuffer,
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
              | { kind: "dispatch"; entryPoint: string; bg: { entries: Map<number, FakeBuffer> } }
              | {
                  kind: "copy";
                  source: FakeBuffer;
                  sourceOffset: number;
                  destination: FakeBuffer;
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
              } else if (step.entryPoint === "csUnpackAndCullOctreeNode") {
                const uniformBuf = step.bg.entries.get(0);
                const packedBuf = step.bg.entries.get(1);
                const counterBuf = step.bg.entries.get(3);
                const outPosBuf = step.bg.entries.get(4);
                const outColBuf = step.bg.entries.get(5);
                if (!uniformBuf || !packedBuf || !counterBuf || !outPosBuf || !outColBuf) continue;
                const uf32 = new Float32Array(
                  uniformBuf.data.buffer,
                  uniformBuf.data.byteOffset,
                  32,
                );
                const uu32 = new Uint32Array(
                  uniformBuf.data.buffer,
                  uniformBuf.data.byteOffset,
                  32,
                );
                const bounds: [number, number, number, number, number, number] = [
                  uf32[0],
                  uf32[1],
                  uf32[2],
                  uf32[0] + uf32[4],
                  uf32[1] + uf32[5],
                  uf32[2] + uf32[6],
                ];
                const decoded = decodePackedOctreeNodeV1(
                  packedBuf.data,
                  { point_count: uu32[3], bounds },
                  ["xyz"],
                );
                const counter = new Uint32Array(
                  counterBuf.data.buffer,
                  counterBuf.data.byteOffset,
                  4,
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
                for (let i = 0; i < decoded.pointCount; i += 1) {
                  const slot = counter[0]++;
                  outPosF32[slot * 4] = decoded.positions[i * 3];
                  outPosF32[slot * 4 + 1] = decoded.positions[i * 3 + 1];
                  outPosF32[slot * 4 + 2] = decoded.positions[i * 3 + 2];
                  outPosF32[slot * 4 + 3] = 1;
                  outColF32[slot * 3] = decoded.heightColors[i * 3];
                  outColF32[slot * 3 + 1] = decoded.heightColors[i * 3 + 1];
                  outColF32[slot * 3 + 2] = decoded.heightColors[i * 3 + 2];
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
                const decoded = decodePackedOctreeNodeV1(
                  packedBuf.data,
                  { point_count: uu32[3], bounds },
                  ["xyz"],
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
                for (let i = 0; i < decoded.pointCount && outputOffset + i < maxOutPoints; i += 1) {
                  const slot = outputOffset + i;
                  outPosF32[slot * 4] = decoded.positions[i * 3];
                  outPosF32[slot * 4 + 1] = decoded.positions[i * 3 + 1];
                  outPosF32[slot * 4 + 2] = decoded.positions[i * 3 + 2];
                  outPosF32[slot * 4 + 3] = 1;
                  outColF32[slot * 4] = decoded.heightColors[i * 3];
                  outColF32[slot * 4 + 1] = decoded.heightColors[i * 3 + 1];
                  outColF32[slot * 4 + 2] = decoded.heightColors[i * 3 + 2];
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
        label: "scene-mock-uniform",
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
    workbenchId: "scene-wb",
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

  return { session, surface, createdBuffers, copyCalls };
}

describe("PointCloudScene shared vec4<f32> position buffer (PCD and Octree)", () => {
  let harness: ReturnType<typeof createSharedSceneWebGpuHarness>;

  beforeEach(() => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    harness = createSharedSceneWebGpuHarness();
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
    mockLoadTimedDecodedPointCloudFrame.mockReset();
    resetWorkbenchGpuRuntimeForTests();
  });

  it("shares the exact GPUBuffer for PCD render and cuboid fit with 1 upload, preserved CPU positions, selection, and 0 B after retire", async () => {
    const pcdPositions = new Float32Array([
      0.2, 0.3, 0.4, 1.2, 1.3, 1.4, 0.7, 0.8, 0.9, 0.9, 1.1, 0.6,
    ]);
    const pcdColors = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 1, 1, 0]);
    mockLoadTimedDecodedPointCloudFrame.mockResolvedValue({
      positions: pcdPositions,
      heightColors: pcdColors,
      intensities: new Float32Array([0.1, 0.5, 0.8, 1.0]),
      nativeRgb: new Float32Array([0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1, 0.1, 0.2, 0.3]),
      totalPoints: 4,
      renderedPoints: 4,
      decimateStride: 1,
      zMin: 0.4,
      zMax: 1.4,
      viewCenter: [0.7, 0.8, 0.9],
      viewRadius: 5,
      groundZ: 0.4,
    });

    const container = document.createElement("div");
    Object.defineProperty(container, "clientWidth", { value: 800 });
    Object.defineProperty(container, "clientHeight", { value: 600 });
    const scene = await PointCloudScene.create(container, { rendererMode: "webgpu" });
    try {
      const stats = await scene.loadPcd("mock://pcd-shared.pcd");
      expect(stats.renderedPoints).toBe(4);
      expect(Array.from(scene.getPointPositions() ?? [])).toEqual(Array.from(pcdPositions));

      const beforeFit = scene.getSharedPositionGpuBuffers();
      expect(beforeFit.ownerBuffer).not.toBeNull();
      expect(beforeFit.renderBuffer).toBe(beforeFit.ownerBuffer);
      expect(beforeFit.uploadCount).toBe(1);

      scene.setBaseColorMode("intensity");
      scene.setBaseColorMode("native_rgb");
      scene.highlightPointMask([0, 2]);
      expect(
        Array.from(scene.getPointsGeometry()!.getAttribute("pointSelection").array).slice(0, 4),
      ).toEqual([1, 0, 1, 0]);

      const snapshot = scene.getSharedPointPositionSnapshot();
      const vramBeforeFit = getWorkbenchGpuRuntime().getStatus(true).pointCloudVramBytes;
      expect(snapshot).not.toBeNull();
      expect(vramBeforeFit).toBeGreaterThanOrEqual(snapshot!.byteLength);

      const box = {
        center: [0.7, 0.8, 0.9] as [number, number, number],
        size: [4, 4, 4] as [number, number, number],
        rotation: [0, 0, 0] as [number, number, number],
      };
      const gpuFit = await scene.fitCuboidLimitsAsync(box, "size", { padding: 0.05 });
      const cpuRef = fitCuboidLimitsCpuFallback(pcdPositions, box, "size", { padding: 0.05 });
      expect(gpuFit?.backend).toBe("webgpu");
      for (let axis = 0; axis < 3; axis += 1) {
        expect(gpuFit!.psr.center[axis]).toBeCloseTo(cpuRef.psr.center[axis], 5);
        expect(gpuFit!.psr.size[axis]).toBeCloseTo(cpuRef.psr.size[axis], 5);
      }

      const afterFit = scene.getSharedPositionGpuBuffers();
      expect(afterFit.renderBuffer).toBe(afterFit.ownerBuffer);
      expect(afterFit.computeBuffer).toBe(afterFit.ownerBuffer);
      expect(afterFit.renderBuffer).toBe(afterFit.computeBuffer);
      expect(afterFit.uploadCount).toBe(1);
      expect(afterFit.computeCpuUploadCount).toBe(0);
      expect(
        harness.copyCalls.some(
          (c) =>
            c.source === (afterFit.ownerBuffer as unknown) ||
            c.destination === (afterFit.ownerBuffer as unknown),
        ),
      ).toBe(false);

      const vramAfterFit = getWorkbenchGpuRuntime().getStatus(true).pointCloudVramBytes;
      const computeDeltaBytes = vramAfterFit - vramBeforeFit;
      expect(computeDeltaBytes).toBeGreaterThan(0);
      expect(computeDeltaBytes).toBeLessThan(4096);
      expect(vramAfterFit).toBeLessThan(vramBeforeFit + snapshot!.byteLength);

      scene.retirePointCloud();
      expect(scene.getSharedPointPositionSnapshot()).toBeNull();
      expect(getWorkbenchGpuRuntime().getStatus(true).pointCloudVramBytes).toBe(0);
      expect(getWorkbenchGpuRuntime().getHandoffTelemetry().retiredDomainBufferBytes).toBe(0);
    } finally {
      scene.dispose();
    }
    expect(getWorkbenchGpuRuntime().getStatus(true).pointCloudVramBytes).toBe(0);
  });

  it("shares the exact GPUBuffer for Octree LOD render and cuboid fit with 1 upload and 0 B after dispose", async () => {
    const bounds: [number, number, number, number, number, number] = [0, 0, 0, 5, 5, 5];
    const octPositions = new Float32Array([
      1.0, 1.0, 1.0, 2.0, 2.0, 2.0, 1.5, 2.5, 1.5, 2.5, 1.5, 2.5,
    ]);
    const packed = encodePackedOctreeNodeV1({ bounds, positions: octPositions });
    const manifest: AapPointCloudLodManifestV1 = {
      schema_version: "aap-pointcloud-lod/v1",
      generation: 1,
      source_fingerprint: "octree-shared",
      total_points: 4,
      axis_convention: "iso_8855",
      bounds: { min: [0, 0, 0], max: [5, 5, 5] },
      attributes: ["xyz"],
      node_format: "aap-pcnode-packed-v1",
      chunk_file: {
        content_id: "oct-c",
        sha256: "oct-s",
        size_bytes: packed.byteLength,
        url: "/oct-shared.bin",
      },
      nodes: [
        {
          id: "root",
          parent: null,
          depth: 0,
          point_count: 4,
          spacing: 0.5,
          bounds,
          byte_offset: 0,
          byte_length: packed.byteLength,
        },
      ],
    };
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(packed, {
        status: 206,
        headers: { "Content-Range": `bytes 0-${packed.byteLength - 1}/${packed.byteLength}` },
      }),
    );

    const container = document.createElement("div");
    Object.defineProperty(container, "clientWidth", { value: 800 });
    Object.defineProperty(container, "clientHeight", { value: 600 });
    const scene = await PointCloudScene.create(container, { rendererMode: "webgpu" });
    try {
      const stats = await scene.loadOctreeLodManifest(manifest, { fetchImpl });
      expect(stats.renderedPoints).toBe(4);
      expect(stats.unpackBackend).toBe("webgpu");

      const cpuPositions = scene.getPointPositions()!;
      expect(cpuPositions.length).toBe(12);

      const box = {
        center: [1.75, 1.75, 1.75] as [number, number, number],
        size: [4, 4, 4] as [number, number, number],
        rotation: [0, 0, 0] as [number, number, number],
      };
      const gpuFit = await scene.fitCuboidLimitsAsync(box, "size", { padding: 0.05 });
      const cpuRef = fitCuboidLimitsCpuFallback(cpuPositions, box, "size", { padding: 0.05 });
      expect(gpuFit?.backend).toBe("webgpu");
      for (let axis = 0; axis < 3; axis += 1) {
        expect(gpuFit!.psr.center[axis]).toBeCloseTo(cpuRef.psr.center[axis], 5);
        expect(gpuFit!.psr.size[axis]).toBeCloseTo(cpuRef.psr.size[axis], 5);
      }

      const buffers = scene.getSharedPositionGpuBuffers();
      expect(buffers.ownerBuffer).not.toBeNull();
      expect(buffers.ownerColorBuffer).not.toBeNull();
      expect(buffers.renderBuffer).toBe(buffers.ownerBuffer);
      expect(buffers.renderColorBuffer).toBe(buffers.ownerColorBuffer);
      expect(buffers.computeBuffer).toBe(buffers.ownerBuffer);
      expect(buffers.renderBuffer).toBe(buffers.computeBuffer);
      expect(buffers.uploadCount).toBe(1);
      expect(buffers.computeCpuUploadCount).toBe(0);
      expect(scene.getReadbackCounters().normalRefinementReadbackCount).toBe(0);
      expect(scene.getReadbackCounters().directGpuUnpackCount).toBe(1);
      expect(scene.getReadbackCounters().toolExplicitReadbackCount).toBe(1);
      expect(
        harness.copyCalls.some(
          (c) =>
            c.source === (buffers.ownerBuffer as unknown) ||
            c.destination === (buffers.ownerBuffer as unknown),
        ),
      ).toBe(false);
    } finally {
      scene.dispose();
    }
    expect(getWorkbenchGpuRuntime().getStatus(true).pointCloudVramBytes).toBe(0);
    expect(getWorkbenchGpuRuntime().getHandoffTelemetry().retiredDomainBufferBytes).toBe(0);
  });
});
