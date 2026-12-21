import { describe, expect, it, vi } from "vitest";
import { RasterResourceCoordinator } from "../stage/shared/rasterResourceCoordinator";
import {
  CUBOID_FIT_COMPUTE_WGSL,
  BRUSH_3D_MASK_COMPUTE_WGSL,
  GpuCuboidFitCompute,
  fitCuboidLimitsCpuFallback,
  floatToSortableUint,
} from "./cuboidFitCompute";
import {
  GpuOctreeCullUnpackPipeline,
  OCTREE_UNPACK_CULL_WGSL,
  OCTREE_UNPACK_DIRECT_WGSL,
  decodePackedOctreeNodeV1,
  encodePackedOctreeNodeV1,
  type AapPointCloudLodManifestV1,
} from "./octreeCullCompute";
import { WorkbenchGpuRuntime, type WorkbenchGpuReadySession } from "./runtime";
import { GPU_BUFFER_USAGE } from "./schemas";
import {
  SHARED_POINT_POSITION_BYTES_PER_POINT,
  SharedPointPositionBuffer,
  attachSharedPointBufferToThreeAttribute,
  detachSharedPointBufferFromThreeAttribute,
  getThreeAttributeGpuBuffer,
  packXyzPositionsToVec4,
  unpackVec4PositionsToXyz,
} from "./sharedPointPositionBuffer";

interface MockGpuBufferRecord {
  readonly label: string;
  readonly size: number;
  readonly usage: number;
  readonly data: Uint8Array;
  destroyed: boolean;
  mapState: GPUBufferMapState;
  getMappedRange(offset?: number, size?: number): ArrayBuffer;
  mapAsync(mode: number, offset?: number, size?: number): Promise<void>;
  unmap(): void;
  destroy(): void;
}

function createMockWebGpuHarness() {
  const createdBuffers: MockGpuBufferRecord[] = [];
  const writeBufferCalls: Array<{
    buffer: MockGpuBufferRecord;
    bufferOffset: number;
    byteLength: number;
  }> = [];
  const copyBufferCalls: Array<{
    source: MockGpuBufferRecord;
    destination: MockGpuBufferRecord;
    size: number;
  }> = [];
  const boundStorageBuffersByEntry = new Map<string, MockGpuBufferRecord[]>();
  const uniformValues = new Map<object, Uint8Array>();

  const createBuffer = (desc: GPUBufferDescriptor): GPUBuffer => {
    const raw = new ArrayBuffer(desc.size);
    const record: MockGpuBufferRecord = {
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
        record.mapState = "mapped";
      },
      unmap() {
        record.mapState = "unmapped";
      },
      destroy() {
        record.destroyed = true;
      },
    };
    createdBuffers.push(record);
    return record as unknown as GPUBuffer;
  };

  let lastFitBindGroup: { entries: Map<number, MockGpuBufferRecord> } | null = null;
  let lastOctreeBindGroup: { entries: Map<number, MockGpuBufferRecord> } | null = null;
  let lastFitUniformInput: Record<string, unknown> | null = null;

  const device = {
    limits: {
      maxStorageBufferBindingSize: 134_217_728,
      maxBufferSize: 268_435_456,
    },
    features: new Set<string>(),
    createBuffer: vi.fn((desc: GPUBufferDescriptor) => createBuffer(desc)),
    createBindGroupLayout: vi.fn((desc: GPUBindGroupLayoutDescriptor) => ({ label: desc.label })),
    createPipelineLayout: vi.fn((desc: GPUPipelineLayoutDescriptor) => ({ desc })),
    createShaderModule: vi.fn((desc: GPUShaderModuleDescriptor) => ({
      label: desc.label,
      code: desc.code,
    })),
    createComputePipeline: vi.fn((desc: GPUComputePipelineDescriptor) => ({
      label: desc.label,
      entryPoint: desc.compute.entryPoint,
    })),
    createBindGroup: vi.fn((desc: GPUBindGroupDescriptor) => {
      const entries = new Map<number, MockGpuBufferRecord>();
      for (const entry of desc.entries) {
        const res = entry.resource as { buffer?: MockGpuBufferRecord };
        if (res.buffer) entries.set(entry.binding, res.buffer);
      }
      const layoutLabel = (desc.layout as { label?: string }).label ?? "unknown";
      const list = boundStorageBuffersByEntry.get(layoutLabel) ?? [];
      const posBuf = entries.get(1) ?? entries.get(4);
      if (posBuf) list.push(posBuf);
      boundStorageBuffersByEntry.set(layoutLabel, list);
      const bg = { layoutLabel, entries };
      if (layoutLabel === "cuboid-fit-bgl") lastFitBindGroup = bg;
      if (layoutLabel === "octree-unpack-cull-bgl") lastOctreeBindGroup = bg;
      return bg as unknown as GPUBindGroup;
    }),
    createCommandEncoder: vi.fn(() => {
      const ops: Array<
        | {
            kind: "dispatch";
            entryPoint: string;
            bg: { entries: Map<number, MockGpuBufferRecord> };
          }
        | {
            kind: "copy";
            source: MockGpuBufferRecord;
            sourceOffset: number;
            destination: MockGpuBufferRecord;
            destinationOffset: number;
            size: number;
          }
      > = [];
      return {
        beginComputePass: vi.fn(() => {
          let activePipeline = "";
          let activeBg: { entries: Map<number, MockGpuBufferRecord> } | null = null;
          return {
            setPipeline: vi.fn((p: { entryPoint: string }) => {
              activePipeline = p.entryPoint;
            }),
            setBindGroup: vi.fn(
              (_index: number, bg: { entries: Map<number, MockGpuBufferRecord> }) => {
                activeBg = bg;
              },
            ),
            dispatchWorkgroups: vi.fn(() => {
              if (activeBg)
                ops.push({ kind: "dispatch", entryPoint: activePipeline, bg: activeBg });
            }),
            end: vi.fn(),
          };
        }),
        copyBufferToBuffer: vi.fn(
          (
            source: MockGpuBufferRecord,
            sourceOffset: number,
            destination: MockGpuBufferRecord,
            destinationOffset: number,
            size: number,
          ) => {
            copyBufferCalls.push({ source, destination, size });
            ops.push({ kind: "copy", source, sourceOffset, destination, destinationOffset, size });
          },
        ),
        finish: vi.fn(() => ({ ops })),
      };
    }),
    queue: {
      writeBuffer: vi.fn(
        (
          buffer: MockGpuBufferRecord,
          bufferOffset: number,
          data: ArrayBuffer | ArrayBufferView,
          dataOffset = 0,
          size?: number,
        ) => {
          const srcBytes = ArrayBuffer.isView(data)
            ? new Uint8Array(
                data.buffer,
                data.byteOffset + dataOffset,
                size ?? data.byteLength - dataOffset,
              )
            : new Uint8Array(data, dataOffset, size ?? data.byteLength - dataOffset);
          buffer.data.set(srcBytes, bufferOffset);
          writeBufferCalls.push({
            buffer,
            bufferOffset,
            byteLength: srcBytes.byteLength,
          });
        },
      ),
      submit: vi.fn(
        (
          commandBuffers: Array<{
            ops?: Array<
              | {
                  kind: "dispatch";
                  entryPoint: string;
                  bg: { entries: Map<number, MockGpuBufferRecord> };
                }
              | {
                  kind: "copy";
                  source: MockGpuBufferRecord;
                  sourceOffset: number;
                  destination: MockGpuBufferRecord;
                  destinationOffset: number;
                  size: number;
                }
            >;
          }>,
        ) => {
          for (const cb of commandBuffers) {
            for (const step of cb.ops ?? []) {
              if (step.kind === "copy") {
                step.destination.data.set(
                  step.source.data.subarray(step.sourceOffset, step.sourceOffset + step.size),
                  step.destinationOffset,
                );
                continue;
              }
              if (step.entryPoint === "csReduceObbPass1" && lastFitUniformInput) {
                const posBuf = step.bg.entries.get(1);
                const atomicsBuf = step.bg.entries.get(2);
                if (!posBuf || !atomicsBuf) continue;
                const posF32 = new Float32Array(
                  posBuf.data.buffer,
                  posBuf.data.byteOffset,
                  posBuf.data.byteLength / 4,
                );
                const pointCount = Number(lastFitUniformInput.pointCount ?? 0);
                const center = lastFitUniformInput.center as { x: number; y: number; z: number };
                const half = lastFitUniformInput.halfSize as { x: number; y: number; z: number };
                const r0 = lastFitUniformInput.rotRow0 as { x: number; y: number; z: number };
                const r1 = lastFitUniformInput.rotRow1 as { x: number; y: number; z: number };
                const r2 = lastFitUniformInput.rotRow2 as { x: number; y: number; z: number };
                const flags = Number(lastFitUniformInput.flags ?? 0);
                const minZCutoff = Number(lastFitUniformInput.minWorldZCutoff ?? -1e9);
                const checkZ = (flags & 1) !== 0;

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
                  if (checkZ && pz < minZCutoff) continue;
                  const dx = px - center.x;
                  const dy = py - center.y;
                  const dz = pz - center.z;
                  const lx = r0.x * dx + r0.y * dy + r0.z * dz;
                  const ly = r1.x * dx + r1.y * dy + r1.z * dz;
                  const lz = r2.x * dx + r2.y * dy + r2.z * dz;
                  if (Math.abs(lx) <= half.x && Math.abs(ly) <= half.y && Math.abs(lz) <= half.z) {
                    count += 1;
                    if (lx < minLx) minLx = lx;
                    if (lx > maxLx) maxLx = lx;
                    if (ly < minLy) minLy = ly;
                    if (ly > maxLy) maxLy = ly;
                    if (lz < minLz) minLz = lz;
                    if (lz > maxLz) maxLz = lz;
                    if (pz < minWz) minWz = pz;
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
                const pointCount = uu32[3];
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
                  { point_count: pointCount, bounds },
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
      const buf = createBuffer({
        label: "mock-uniform",
        size: 256,
        usage: GPU_BUFFER_USAGE.UNIFORM | GPU_BUFFER_USAGE.COPY_DST,
      });
      return {
        buffer: buf,
        write: vi.fn((val: Record<string, unknown>) => {
          lastFitUniformInput = val;
          uniformValues.set(buf, new Uint8Array(256));
        }),
      };
    }),
    unwrap: vi.fn((b: GPUBuffer) => b),
  };

  const session: WorkbenchGpuReadySession = {
    generation: 1,
    workbenchId: "test-wb",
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

  const runtime = new WorkbenchGpuRuntime({
    coordinator: new RasterResourceCoordinator(),
    gpu: null,
  });

  return {
    runtime,
    session,
    device,
    createdBuffers,
    writeBufferCalls,
    copyBufferCalls,
    getLastFitBindGroup: () => lastFitBindGroup,
    getLastOctreeBindGroup: () => lastOctreeBindGroup,
  };
}

describe("SharedPointPositionBuffer and vec4<f32> compute unification", () => {
  it("packs xyz to vec4<f32> with w=1 and unpacks back cleanly", () => {
    const xyz = new Float32Array([1.5, -2.25, 3.75, 4, 5, 6]);
    const vec4 = packXyzPositionsToVec4(xyz);
    expect(Array.from(vec4)).toEqual([1.5, -2.25, 3.75, 1, 4, 5, 6, 1]);
    expect(Array.from(unpackVec4PositionsToXyz(vec4))).toEqual(Array.from(xyz));
  });

  it("shares one vec4<f32> GPUBuffer directly between Three.js attribute map and GpuCuboidFitCompute with 1 upload and deduplicated VRAM", async () => {
    expect(CUBOID_FIT_COMPUTE_WGSL).toContain("var<storage, read> positions: array<vec4<f32>>");
    expect(BRUSH_3D_MASK_COMPUTE_WGSL).toContain("var<storage, read> positions: array<vec4<f32>>");

    const harness = createMockWebGpuHarness();
    const shared = new SharedPointPositionBuffer(harness.runtime, harness.session, {
      label: "test-shared-vec4",
    });

    const positions = new Float32Array([
      1.0, 2.0, 0.5, 2.0, 2.5, 1.0, 1.5, 1.5, 1.5, 1.8, 2.2, 0.8, 50.0, 50.0, 10.0,
    ]);
    const snap = shared.uploadFromXyz(positions, {
      sourceKind: "pcd",
      sourceKey: "pcd:1",
      pointCount: 5,
    });
    expect(snap).not.toBeNull();
    expect(snap!.uploadCount).toBe(1);
    expect(snap!.generation).toBe(1);
    expect(snap!.pointCount).toBe(5);
    expect(snap!.byteLength).toBe(snap!.capacityPoints * SHARED_POINT_POSITION_BYTES_PER_POINT);
    expect(snap!.buffer.usage & GPU_BUFFER_USAGE.STORAGE).toBe(GPU_BUFFER_USAGE.STORAGE);
    expect(snap!.buffer.usage & GPU_BUFFER_USAGE.VERTEX).toBe(GPU_BUFFER_USAGE.VERTEX);

    const threeMap = new WeakMap<object, { buffer?: GPUBuffer }>();
    const mockThreeRenderer = {
      backend: {
        isWebGPUBackend: true,
        device: harness.session.device,
        get(obj: object) {
          let entry = threeMap.get(obj);
          if (!entry) {
            entry = {};
            threeMap.set(obj, entry);
          }
          return entry;
        },
        delete(obj: object) {
          threeMap.delete(obj);
        },
      },
    };
    const fakeThreeAttr = { id: 1 };
    expect(attachSharedPointBufferToThreeAttribute(mockThreeRenderer, fakeThreeAttr, snap!)).toBe(
      true,
    );
    const renderBuffer = getThreeAttributeGpuBuffer(mockThreeRenderer, fakeThreeAttr);

    const cuboidFit = new GpuCuboidFitCompute(harness.runtime, harness.session);
    expect(cuboidFit.bindSharedPositionBuffer(shared)).toBe(true);

    const box = {
      center: [1.5, 2.0, 1.0] as [number, number, number],
      size: [3.0, 3.0, 3.0] as [number, number, number],
      rotation: [0, 0, 0] as [number, number, number],
    };
    const writesBeforeFit = harness.writeBufferCalls.filter(
      (c) => c.buffer === (snap!.buffer as unknown),
    ).length;
    const gpuRes = await cuboidFit.fitCuboidLimits(
      positions,
      box,
      "size",
      { padding: 0.05 },
      "pcd:1",
    );
    const cpuRef = fitCuboidLimitsCpuFallback(positions, box, "size", { padding: 0.05 });

    const fitBuffer = cuboidFit.getActivePositionBuffer();
    expect(renderBuffer).toBe(snap!.buffer);
    expect(fitBuffer).toBe(snap!.buffer);
    expect(renderBuffer).toBe(fitBuffer);
    expect(harness.getLastFitBindGroup()?.entries.get(1)).toBe(snap!.buffer);

    expect(shared.getUploadCount()).toBe(1);
    expect(cuboidFit.getCpuUploadCount()).toBe(0);
    expect(writesBeforeFit).toBe(1);
    expect(
      harness.writeBufferCalls.filter((c) => c.buffer === (snap!.buffer as unknown)).length,
    ).toBe(1);
    expect(
      harness.copyBufferCalls.some(
        (c) =>
          c.source === (snap!.buffer as unknown) || c.destination === (snap!.buffer as unknown),
      ),
    ).toBe(false);

    expect(gpuRes.backend).toBe("webgpu");
    for (let axis = 0; axis < 3; axis += 1) {
      expect(gpuRes.psr.center[axis]).toBeCloseTo(cpuRef.psr.center[axis], 5);
      expect(gpuRes.psr.size[axis]).toBeCloseTo(cpuRef.psr.size[axis], 5);
    }

    const vramWithShared = harness.runtime.getStatus(true).pointCloudVramBytes;
    expect(vramWithShared).toBe(shared.getAllocatedBytes());
    expect(cuboidFit.getAllocatedBytes()).toBeLessThan(shared.getAllocatedBytes());

    cuboidFit.dispose();
    expect((snap!.buffer as unknown as MockGpuBufferRecord).destroyed).toBe(false);
    detachSharedPointBufferFromThreeAttribute(mockThreeRenderer, fakeThreeAttr);
    expect(getThreeAttributeGpuBuffer(mockThreeRenderer, fakeThreeAttr)).toBeNull();
    expect((snap!.buffer as unknown as MockGpuBufferRecord).destroyed).toBe(false);

    shared.dispose();
    expect((snap!.buffer as unknown as MockGpuBufferRecord).destroyed).toBe(true);
    expect(harness.runtime.getStatus(true).pointCloudVramBytes).toBe(0);
    expect(harness.runtime.getHandoffTelemetry().retiredDomainBufferBytes).toBe(0);
  });

  it("unpacks octree nodes into vec4<f32> layout while preserving CPU xyz array compatibility", async () => {
    expect(OCTREE_UNPACK_CULL_WGSL).toContain(
      "var<storage, read_write> outPositions: array<vec4<f32>>",
    );
    const harness = createMockWebGpuHarness();
    const pipeline = new GpuOctreeCullUnpackPipeline(harness.runtime, harness.session);
    const bounds: [number, number, number, number, number, number] = [0, 0, 0, 10, 10, 10];
    const sourcePositions = new Float32Array([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const packed = encodePackedOctreeNodeV1({ bounds, positions: sourcePositions });
    const manifest: AapPointCloudLodManifestV1 = {
      schema_version: "aap-pointcloud-lod/v1",
      generation: 1,
      source_fingerprint: "octree-vec4",
      total_points: 3,
      axis_convention: "iso_8855",
      bounds: { min: [0, 0, 0], max: [10, 10, 10] },
      attributes: ["xyz"],
      node_format: "aap-pcnode-packed-v1",
      chunk_file: { content_id: "c", sha256: "s", size_bytes: packed.byteLength },
      nodes: [
        {
          id: "root",
          parent: null,
          depth: 0,
          point_count: 3,
          spacing: 1,
          bounds,
          byte_offset: 0,
          byte_length: packed.byteLength,
        },
      ],
    };

    const result = await pipeline.unpackBatch({
      manifest,
      nodes: [{ node: manifest.nodes[0], packedBytes: packed }],
      maxPoints: 3,
    });

    expect(result.backend).toBe("webgpu");
    expect(result.pointCount).toBe(3);
    expect(result.positions.length).toBe(9);
    expect(result.positionsVec4?.length).toBe(12);
    for (let i = 0; i < 3; i += 1) {
      expect(result.positions[i * 3]).toBeCloseTo(sourcePositions[i * 3], 3);
      expect(result.positions[i * 3 + 1]).toBeCloseTo(sourcePositions[i * 3 + 1], 3);
      expect(result.positions[i * 3 + 2]).toBeCloseTo(sourcePositions[i * 3 + 2], 3);
      expect(result.positionsVec4![i * 4 + 3]).toBe(1);
    }

    const shared = new SharedPointPositionBuffer(harness.runtime, harness.session);
    const snap = shared.uploadFromVec4(result.positionsVec4!, {
      sourceKind: "octree",
      sourceKey: "octree:1",
      pointCount: result.pointCount,
    });
    expect(snap?.uploadCount).toBe(1);
    expect(snap?.pointCount).toBe(3);

    pipeline.dispose();
    shared.dispose();
    expect(harness.runtime.getStatus(true).pointCloudVramBytes).toBe(0);
  });

  it("carries point identity metadata on snapshots and never invokes mapAsync after device invalidation", async () => {
    const harness = createMockWebGpuHarness();
    const shared = new SharedPointPositionBuffer(harness.runtime, harness.session, {
      label: "test-versioned-vec4",
    });
    const positions = new Float32Array([0, 0, 0, 1, 1, 1, 2, 2, 2, 3, 3, 3]);
    const snap = shared.uploadFromXyz(positions, {
      sourceKind: "pcd",
      sourceKey: "pcd:v1",
      sourceIdentity: "https://example.invalid/frame.pcd",
      sceneGeneration: 4,
      pointVersion: 7,
      activeNodeIds: [],
      pointIndexStride: 2,
      pointCount: 4,
    });
    expect(snap).not.toBeNull();
    expect(snap).toMatchObject({
      sourceKind: "pcd",
      sourceIdentity: "https://example.invalid/frame.pcd",
      sceneGeneration: 4,
      pointVersion: 7,
      activeNodeIds: [],
      pointIndexStride: 2,
    });

    const cuboidFit = new GpuCuboidFitCompute(harness.runtime, harness.session);
    cuboidFit.bindSharedPositionBuffer(shared);
    const octreePipeline = new GpuOctreeCullUnpackPipeline(harness.runtime, harness.session);

    const mapAsyncSpies = harness.createdBuffers.map((buf) => vi.spyOn(buf, "mapAsync"));

    shared.invalidate();
    cuboidFit.invalidate();
    octreePipeline.invalidate();

    expect(shared.isInvalidated()).toBe(true);
    expect(shared.getSnapshot()).toBeNull();
    expect(shared.getBuffer()).toBeNull();
    expect(cuboidFit.getActivePositionBuffer()).toBeNull();

    const box = {
      center: [1, 1, 1] as [number, number, number],
      size: [5, 5, 5] as [number, number, number],
      rotation: [0, 0, 0] as [number, number, number],
    };
    await expect(
      cuboidFit.fitCuboidLimits(positions, box, "size", { padding: 0.05 }, "pcd:v1"),
    ).rejects.toMatchObject({ name: "AbortError" });

    const bounds: [number, number, number, number, number, number] = [0, 0, 0, 5, 5, 5];
    const packed = encodePackedOctreeNodeV1({ bounds, positions });
    const manifest: AapPointCloudLodManifestV1 = {
      schema_version: "aap-pointcloud-lod/v1",
      generation: 1,
      source_fingerprint: "octree-lost",
      total_points: 4,
      axis_convention: "iso_8855",
      bounds: { min: [0, 0, 0], max: [5, 5, 5] },
      attributes: ["xyz"],
      node_format: "aap-pcnode-packed-v1",
      chunk_file: { content_id: "c", sha256: "s", size_bytes: packed.byteLength },
      nodes: [
        {
          id: "root",
          parent: null,
          depth: 0,
          point_count: 4,
          spacing: 1,
          bounds,
          byte_offset: 0,
          byte_length: packed.byteLength,
        },
      ],
    };
    await expect(
      octreePipeline.unpackBatch({
        manifest,
        nodes: [{ node: manifest.nodes[0], packedBytes: packed }],
        maxPoints: 4,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });

    for (const spy of mapAsyncSpies) {
      expect(spy).not.toHaveBeenCalled();
    }
    expect(harness.runtime.getStatus(true).pointCloudVramBytes).toBe(0);
  });

  it("unpacks octree nodes directly into shared vec4 position and color GPUBuffers with zero mapAsync readbacks", () => {
    expect(OCTREE_UNPACK_DIRECT_WGSL).toContain(
      "var<storage, read_write> outPositions: array<vec4<f32>>",
    );
    expect(OCTREE_UNPACK_DIRECT_WGSL).toContain(
      "var<storage, read_write> outColors: array<vec4<f32>>",
    );
    const harness = createMockWebGpuHarness();
    const shared = new SharedPointPositionBuffer(harness.runtime, harness.session, {
      label: "test-direct-octree",
    });
    const pipeline = new GpuOctreeCullUnpackPipeline(harness.runtime, harness.session);

    const boundsA: [number, number, number, number, number, number] = [0, 0, 0, 10, 10, 10];
    const boundsB: [number, number, number, number, number, number] = [10, 0, 0, 20, 10, 10];
    const posA = new Float32Array([1, 2, 3, 4, 5, 6]);
    const posB = new Float32Array([12, 3, 4, 18, 7, 8]);
    const rgbA = new Float32Array([1, 0, 0, 0, 1, 0]);
    const rgbB = new Float32Array([0, 0, 1, 1, 1, 0]);
    const packedA = encodePackedOctreeNodeV1({ bounds: boundsA, positions: posA, nativeRgb: rgbA });
    const packedB = encodePackedOctreeNodeV1({ bounds: boundsB, positions: posB, nativeRgb: rgbB });
    const manifest: AapPointCloudLodManifestV1 = {
      schema_version: "aap-pointcloud-lod/v1",
      generation: 1,
      source_fingerprint: "octree-direct-v1",
      total_points: 4,
      axis_convention: "iso_8855",
      bounds: { min: [0, 0, 0], max: [20, 10, 10] },
      attributes: ["xyz", "rgb"],
      node_format: "aap-pcnode-packed-v1",
      chunk_file: {
        content_id: "direct-c",
        sha256: "direct-s",
        size_bytes: packedA.byteLength + packedB.byteLength,
      },
      nodes: [
        {
          id: "n0",
          parent: null,
          depth: 0,
          point_count: 2,
          spacing: 1,
          bounds: boundsA,
          byte_offset: 0,
          byte_length: packedA.byteLength,
        },
        {
          id: "n1",
          parent: "n0",
          depth: 1,
          point_count: 2,
          spacing: 0.5,
          bounds: boundsB,
          byte_offset: packedA.byteLength,
          byte_length: packedB.byteLength,
        },
      ],
    };

    const target = shared.prepareDirectGpuWrite(4, { withColorBuffer: true });
    expect(target?.colorBuffer).not.toBeNull();
    const mapAsyncSpies = harness.createdBuffers.map((buf) => vi.spyOn(buf, "mapAsync"));

    const direct = pipeline.unpackBatchDirectToGpu({
      manifest,
      nodes: [
        { node: manifest.nodes[0], packedBytes: packedA },
        { node: manifest.nodes[1], packedBytes: packedB },
      ],
      maxPoints: 4,
      targetPositionBuffer: target!.positionBuffer,
      targetColorBuffer: target!.colorBuffer!,
      targetCapacityPoints: target!.capacityPoints,
      preferNativeRgb: true,
    });
    expect(direct).not.toBeNull();
    expect(direct!.backend).toBe("webgpu");
    expect(direct!.pointCount).toBe(4);
    expect(direct!.readbackCount).toBe(0);
    expect(pipeline.getReadbackCounters()).toEqual({
      directGpuUnpackCount: 1,
      normalRefinementReadbackCount: 0,
      diagnosticReadbackCount: 0,
    });

    const snap = shared.commitDirectGpuWrite({
      sourceKind: "octree",
      sourceKey: "octree:direct:1",
      sourceIdentity: manifest.source_fingerprint,
      sceneGeneration: 1,
      pointVersion: 1,
      activeNodeIds: ["n0", "n1"],
      pointCount: direct!.pointCount,
      hasDirectColors: true,
    });
    expect(snap?.buffer).toBe(target!.positionBuffer);
    expect(snap?.colorBuffer).toBe(target!.colorBuffer);
    expect(snap?.hasDirectColors).toBe(true);
    expect(snap?.gpuDirectWriteCount).toBe(1);

    const posRec = target!.positionBuffer as unknown as MockGpuBufferRecord;
    const colRec = target!.colorBuffer as unknown as MockGpuBufferRecord;
    const posF32 = new Float32Array(posRec.data.buffer, posRec.data.byteOffset, 16);
    const colF32 = new Float32Array(colRec.data.buffer, colRec.data.byteOffset, 16);
    expect(posF32[0]).toBeCloseTo(1, 3);
    expect(posF32[4]).toBeCloseTo(4, 3);
    expect(posF32[8]).toBeCloseTo(12, 3);
    expect(posF32[12]).toBeCloseTo(18, 3);
    expect(colF32[0]).toBeCloseTo(1, 2);
    expect(colF32[5]).toBeCloseTo(1, 2);
    expect(colF32[10]).toBeCloseTo(1, 2);
    expect(colF32[12]).toBeCloseTo(1, 2);

    for (const spy of mapAsyncSpies) {
      expect(spy).not.toHaveBeenCalled();
    }
    expect(harness.copyBufferCalls).toHaveLength(0);

    pipeline.dispose();
    shared.dispose();
    expect(harness.runtime.getStatus(true).pointCloudVramBytes).toBe(0);
  });
});
