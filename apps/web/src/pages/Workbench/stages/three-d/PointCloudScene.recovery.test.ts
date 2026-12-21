import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useAuthStore } from "@/stores/authStore";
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
import { buildDepthRaster } from "./geometry/depthmap";
import type { DecodedPointCloudFrame } from "./geometry/pointcloudFrame";
import {
  resolveDrawSlotFromPcdFileIndex,
  resolvePcdFileIndexFromDrawSlot,
} from "./pointCloudIdentity";
import type {
  PointCloudRendererSurface,
  RendererFactoryOptions,
} from "./rendering/pointCloudRenderer";

const mockCreatePointCloudRenderer =
  vi.fn<(options: RendererFactoryOptions) => Promise<PointCloudRendererSurface>>();
const mockLoadTimedDecodedPointCloudFrame = vi.fn();
const mockCreateTaskPointCloudLodFetcher = vi.fn();

vi.mock("./rendering/pointCloudRenderer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./rendering/pointCloudRenderer")>();
  return {
    ...actual,
    createPointCloudRenderer: (options: RendererFactoryOptions) =>
      mockCreatePointCloudRenderer(options),
  };
});

vi.mock("./pointCloudAssetCache", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./pointCloudAssetCache")>();
  return {
    ...actual,
    loadTimedDecodedPointCloudFrame: (...args: unknown[]) =>
      mockLoadTimedDecodedPointCloudFrame(...args),
    createTaskPointCloudLodFetcher: (manifestUrl: string, taskId: string) =>
      mockCreateTaskPointCloudLodFetcher.getMockImplementation()
        ? mockCreateTaskPointCloudLodFetcher(manifestUrl, taskId)
        : actual.createTaskPointCloudLodFetcher(manifestUrl, taskId),
  };
});

import { PointCloudScene, type PointCloudViewState, type SceneBox } from "./PointCloudScene";
import { usePointCloudScene } from "./usePointCloudScene";

interface FakeBuffer {
  readonly label: string;
  readonly size: number;
  readonly usage: number;
  readonly data: Uint8Array;
  destroyed: boolean;
  mapState: GPUBufferMapState;
  mapAsyncCalls: number;
  getMappedRange(offset?: number, size?: number): ArrayBuffer;
  mapAsync(mode: number, offset?: number, size?: number): Promise<void>;
  unmap(): void;
  destroy(): void;
}

function createRecoveryWebGpuHarness(options?: {
  deferFitMapAsync?: boolean;
  deferBrushMapAsync?: boolean;
  deferOctreeMapAsync?: boolean;
}) {
  const createdBuffers: FakeBuffer[] = [];
  let lastFitUniform: Record<string, unknown> | null = null;
  let lastBrushUniform: Record<string, unknown> | null = null;
  const pendingMaps: Array<{ label: string; resolve: () => void; reject: (err: unknown) => void }> =
    [];
  let mapAsyncCallsAfterLoss = 0;
  let deviceMarkedLost = false;
  let capturedOnDeviceLost: ((reason: string) => void) | undefined;

  const makeBuffer = (desc: GPUBufferDescriptor): GPUBuffer => {
    const raw = new ArrayBuffer(desc.size);
    const rec: FakeBuffer = {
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
        if (deviceMarkedLost) {
          mapAsyncCallsAfterLoss += 1;
          throw new DOMException("mapAsync called on lost device", "OperationError");
        }
        const shouldDefer =
          (options?.deferFitMapAsync && rec.label === "cuboid-fit-readback") ||
          (options?.deferBrushMapAsync && rec.label === "brush-3d-readback-indices") ||
          (options?.deferOctreeMapAsync && rec.label === "octree-readback-positions-vec4");
        if (shouldDefer) {
          await new Promise<void>((resolve, reject) => {
            pendingMaps.push({ label: rec.label, resolve, reject });
          });
        }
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
              } else if (step.entryPoint === "csSelectPointMaskDisc" && lastBrushUniform) {
                const counterBuf = step.bg.entries.get(2);
                const outIdxBuf = step.bg.entries.get(3);
                if (!counterBuf || !outIdxBuf) continue;
                const stride = Number(lastBrushUniform.pointIndexStride ?? 1);
                const pointCount = Number(lastBrushUniform.pointCount ?? 0);
                const counter = new Uint32Array(
                  counterBuf.data.buffer,
                  counterBuf.data.byteOffset,
                  4,
                );
                const out = new Uint32Array(
                  outIdxBuf.data.buffer,
                  outIdxBuf.data.byteOffset,
                  Math.max(1, pointCount),
                );
                counter[0] = Math.min(pointCount, 2);
                out[0] = 0;
                if (pointCount > 1) out[1] = stride;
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

  let uniformIndex = 0;
  const root = {
    createUniform: vi.fn(() => {
      const idx = uniformIndex++;
      const buf = makeBuffer({
        label: `recovery-uniform-${idx}`,
        size: 256,
        usage: GPU_BUFFER_USAGE.UNIFORM | GPU_BUFFER_USAGE.COPY_DST,
      });
      return {
        buffer: buf,
        write: vi.fn((val: Record<string, unknown>) => {
          if ("discCenterNdc" in val) lastBrushUniform = val;
          else lastFitUniform = val;
        }),
      };
    }),
    unwrap: vi.fn((b: GPUBuffer) => b),
  };

  const session: WorkbenchGpuReadySession = {
    generation: 1,
    workbenchId: "recovery-wb",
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
  const makeSurface = (actualBackend: "webgpu" | "webgl2-fallback"): PointCloudRendererSurface => ({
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
      ...(actualBackend === "webgpu"
        ? {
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
          }
        : {}),
    } as unknown as PointCloudRendererSurface["renderer"],
    status: {
      requestedMode: actualBackend,
      actualBackend,
      initMs: 1,
      fallbackReason: actualBackend === "webgl2-fallback" ? "webgpu-device-lost" : null,
      sessionGeneration: actualBackend === "webgpu" ? 1 : undefined,
      sharedDevice: actualBackend === "webgpu",
      msaaSamples: actualBackend === "webgpu" ? 4 : 0,
    },
  });

  const markDeviceLost = () => {
    deviceMarkedLost = true;
  };

  const setOnDeviceLost = (cb?: (reason: string) => void) => {
    capturedOnDeviceLost = cb;
  };

  const triggerOnDeviceLost = (reason: string) => {
    deviceMarkedLost = true;
    capturedOnDeviceLost?.(reason);
  };

  const resolvePendingMaps = () => {
    while (pendingMaps.length > 0) {
      pendingMaps.shift()?.resolve();
    }
  };

  return {
    session,
    createdBuffers,
    pendingMaps,
    makeSurface,
    markDeviceLost,
    setOnDeviceLost,
    triggerOnDeviceLost,
    resolvePendingMaps,
    getMapAsyncCallsAfterLoss: () => mapAsyncCallsAfterLoss,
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

function makePcdFrame(
  positions: Float32Array,
  decimateStride = 1,
  groundZ = 0,
): DecodedPointCloudFrame {
  const renderedPoints = Math.floor(positions.length / 3);
  const heightColors = new Float32Array(renderedPoints * 3);
  for (let i = 0; i < renderedPoints; i += 1) {
    heightColors[i * 3] = 0.2;
    heightColors[i * 3 + 1] = 0.6;
    heightColors[i * 3 + 2] = 0.9;
  }
  return {
    positions,
    heightColors,
    intensities: null,
    nativeRgb: null,
    totalPoints: renderedPoints * decimateStride,
    renderedPoints,
    decimateStride,
    viewCenter: [0, 0, 1],
    viewRadius: 6,
    groundZ,
    zMin: groundZ,
    zMax: 3,
  };
}

function makeTwoLevelOctreeFixture(fingerprint: string, offsetX = 0) {
  const rootBounds: [number, number, number, number, number, number] = [
    offsetX - 5,
    -5,
    0,
    offsetX + 5,
    5,
    5,
  ];
  const childBounds: [number, number, number, number, number, number] = [
    offsetX - 2,
    -2,
    0,
    offsetX + 2,
    2,
    4,
  ];
  const rootPositions = new Float32Array([
    offsetX,
    0,
    1.0,
    offsetX + 1.0,
    0.5,
    1.5,
    offsetX - 1.0,
    -0.5,
    2.0,
    offsetX + 0.5,
    -0.5,
    1.2,
  ]);
  const childPositions = new Float32Array([
    offsetX + 0.2,
    0.2,
    1.8,
    offsetX + 0.8,
    0.8,
    2.2,
    offsetX - 0.6,
    0.4,
    2.4,
    offsetX + 0.1,
    -0.3,
    1.6,
  ]);
  const rootBytes = encodePackedOctreeNodeV1({ bounds: rootBounds, positions: rootPositions });
  const childBytes = encodePackedOctreeNodeV1({ bounds: childBounds, positions: childPositions });
  const combined = new Uint8Array(rootBytes.byteLength + childBytes.byteLength);
  combined.set(rootBytes, 0);
  combined.set(childBytes, rootBytes.byteLength);
  const manifest: AapPointCloudLodManifestV1 = {
    schema_version: "aap-pointcloud-lod/v1",
    generation: 1,
    source_fingerprint: fingerprint,
    total_points: 8,
    axis_convention: "iso_8855",
    bounds: { min: [offsetX - 5, -5, 0], max: [offsetX + 5, 5, 5] },
    attributes: ["xyz"],
    node_format: "aap-pcnode-packed-v1",
    chunk_file: {
      content_id: `content-${fingerprint}`,
      sha256: `sha-${fingerprint}`,
      size_bytes: combined.byteLength,
      url: `/${fingerprint}.bin`,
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
        id: "child-0",
        parent: "root",
        depth: 1,
        point_count: 4,
        spacing: 1.0,
        bounds: childBounds,
        byte_offset: rootBytes.byteLength,
        byte_length: childBytes.byteLength,
      },
    ],
  };
  return { manifest, combined, rootBytes, childBytes, rootPositions, childPositions };
}

function makeRangeFetch(
  combined: Uint8Array,
  onRequest?: (start: number, end: number) => Promise<Response | null> | Response | null,
) {
  return vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
    const headers = init?.headers as Record<string, string> | undefined;
    const range = headers?.Range ?? headers?.range ?? "";
    const match = /^bytes=(\d+)-(\d+)$/.exec(range);
    const start = match ? Number(match[1]) : 0;
    const end = match ? Number(match[2]) : combined.byteLength - 1;
    if (onRequest) {
      const custom = await onRequest(start, end);
      if (custom) return custom;
    }
    const slice = combined.subarray(start, end + 1);
    return new Response(slice, {
      status: 206,
      headers: {
        "Content-Range": `bytes ${start}-${end}/${combined.byteLength}`,
      },
    });
  });
}

function setSignedInUser(userId = "user-a", token = "tok-a") {
  useAuthStore.getState().setAuth(token, {
    id: userId,
    name: "Test User",
    email: `${userId}@example.net`,
    role: "annotator",
    group_name: null,
    status: "active",
    created_at: "",
  });
}

describe("U1b-2 Point identity, version contract, and CPU recovery matrix", () => {
  beforeEach(() => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    resetWorkbenchGpuRuntimeForTests();
    setSignedInUser("user-a", "tok-a");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    mockCreatePointCloudRenderer.mockReset();
    mockLoadTimedDecodedPointCloudFrame.mockReset();
    mockCreateTaskPointCloudLodFetcher.mockReset();
    useAuthStore.getState().logout();
    resetWorkbenchGpuRuntimeForTests();
  });

  it("enforces PCD vs Octree index semantics and preserves selected point identity across spreadPointBudget interleaving", async () => {
    const harness = createRecoveryWebGpuHarness();
    const runtime = getWorkbenchGpuRuntime();
    vi.spyOn(runtime, "getActiveSession").mockReturnValue(harness.session);
    vi.spyOn(runtime, "acquireSession").mockResolvedValue(harness.session);
    vi.spyOn(runtime, "isCurrentSession").mockImplementation((s) => s === harness.session);
    mockCreatePointCloudRenderer.mockImplementation(async (opts) => {
      harness.setOnDeviceLost(opts.onDeviceLost);
      return harness.makeSurface("webgpu");
    });

    const pcdCount = 120_000;
    const pcdPositions = new Float32Array(pcdCount * 3);
    for (let i = 0; i < pcdCount; i += 1) {
      pcdPositions[i * 3] = (i % 100) * 0.1;
      pcdPositions[i * 3 + 1] = Math.floor(i / 100) * 0.01;
      pcdPositions[i * 3 + 2] = 1.0;
    }
    const stride = 3;
    mockLoadTimedDecodedPointCloudFrame.mockResolvedValue(makePcdFrame(pcdPositions, stride, 0));

    const scene = await PointCloudScene.create(makeContainer(), { rendererMode: "webgpu" });
    try {
      await scene.loadPcd("mock://dense.pcd");
      const version = scene.getPointVersion();
      expect(version).not.toBeNull();
      expect(version).toMatchObject({
        sourceKind: "pcd",
        sourceIdentity: "mock://dense.pcd",
        sceneGeneration: 1,
        pointVersion: 1,
        pointIndexStride: stride,
        activeNodeIds: [],
        renderedPointCount: pcdCount,
      });

      const targetLogical = 12_345;
      const targetFileIndex = targetLogical * stride;
      scene.highlightPointMask([targetFileIndex]);

      const beforeSlot = resolveDrawSlotFromPcdFileIndex(scene.getPointVersion(), targetFileIndex);
      expect(beforeSlot).toBe(targetLogical);
      expect(
        (scene.getPointsGeometry()!.getAttribute("pointSelection").array as Float32Array)[
          beforeSlot!
        ],
      ).toBe(1);

      scene.setPointBudgetConfig({ mode: "manual", manualBudget: 100_000 });
      const interleavedVersion = scene.getPointVersion()!;
      expect(interleavedVersion.drawSlotMapping.interleaved).toBe(true);
      const afterSlot = resolveDrawSlotFromPcdFileIndex(interleavedVersion, targetFileIndex);
      expect(afterSlot).not.toBeNull();
      expect(resolvePcdFileIndexFromDrawSlot(interleavedVersion, afterSlot!)).toBe(targetFileIndex);
      expect(
        (scene.getPointsGeometry()!.getAttribute("pointSelection").array as Float32Array)[
          afterSlot!
        ],
      ).toBe(1);

      const octree = makeTwoLevelOctreeFixture("octree-no-mask", 0);
      await scene.loadOctreeLodManifest(octree.manifest, {
        fetchImpl: makeRangeFetch(octree.combined),
      });
      const octVersion = scene.getPointVersion()!;
      expect(octVersion).toMatchObject({
        sourceKind: "octree",
        sourceIdentity: "octree-no-mask",
        sceneGeneration: 2,
        activeNodeIds: ["root"],
        pointIndexStride: 1,
      });
      expect(scene.getPointMaskSourceGeneration()).toBeNull();
      expect(scene.selectPointMaskInScreenRect(0, 0, 800, 600)).toBeNull();
      expect(
        scene.selectPointMaskInScreenPolygon([
          { x: 0, y: 0 },
          { x: 800, y: 0 },
          { x: 800, y: 600 },
          { x: 0, y: 600 },
        ]),
      ).toBeNull();
      await expect(scene.selectPointMaskInScreenDiscAsync(400, 300, 200)).resolves.toBeNull();
      expect(scene.regionGrowPointMaskAt(400, 300)).toBeNull();

      scene.applyViewState({
        position: [0, 0, 8],
        target: [0, 0, 1],
        up: [0, 1, 0],
        mode: "orbit",
      });
      const hit = scene.pickPoint(400, 300);
      expect(hit).not.toBeNull();
      expect(hit!.pointIndex).toBeNull();
      expect(hit!.position[2]).toBeCloseTo(1.0, 2);
    } finally {
      scene.dispose();
    }
  });

  it("recovers at root-node-ready on device loss with zero readbacks on lost GPU, preserving view, boxes, fit, picking, tri-view, and depth raster", async () => {
    const harness = createRecoveryWebGpuHarness();
    const runtime = getWorkbenchGpuRuntime();
    let gpuLost = false;
    vi.spyOn(runtime, "getActiveSession").mockImplementation(() =>
      gpuLost ? null : harness.session,
    );
    vi.spyOn(runtime, "acquireSession").mockImplementation(async () =>
      gpuLost ? null : harness.session,
    );
    vi.spyOn(runtime, "isCurrentSession").mockImplementation(
      (s) => !gpuLost && s === harness.session,
    );
    mockCreatePointCloudRenderer.mockImplementation(async (opts) => {
      harness.setOnDeviceLost(opts.onDeviceLost);
      return harness.makeSurface("webgpu");
    });

    const octree = makeTwoLevelOctreeFixture("octree-root-loss", 0);
    const scene = await PointCloudScene.create(makeContainer(), { rendererMode: "webgpu" });
    try {
      await scene.loadOctreeLodManifest(octree.manifest, {
        fetchImpl: makeRangeFetch(octree.combined),
      });

      const customView: PointCloudViewState = {
        position: [0, -6, 4],
        target: [0, 0, 1.5],
        up: [0, 0, 1],
        mode: "orbit",
      };
      scene.applyViewState(customView);

      const uncommittedBoxes: SceneBox[] = [
        {
          id: "draft-box-1",
          center: [0, 0, 1.5],
          size: [4, 4, 4],
          rotation: [0, 0, 0],
          color: "#22c55e",
          selected: true,
        },
      ];
      scene.setBoxes(uncommittedBoxes);
      scene.attachTransform("draft-box-1");
      scene.setTriViewBox({
        center: [0, 0, 1.5],
        size: [4, 4, 4],
        rotation: [0, 0, 0],
      });

      const states: string[] = [];
      scene.subscribeRecoveryState((st) => states.push(st?.kind ?? "null"));

      gpuLost = true;
      harness.markDeviceLost();
      const recoveredState = await scene.recoverFromDeviceLoss("simulated-root-device-loss");

      expect(states).toEqual(["recovering", "ready"]);
      expect(recoveredState.kind).toBe("ready");
      expect(harness.getMapAsyncCallsAfterLoss()).toBe(0);
      expect(scene.getSharedPointPositionSnapshot()).toBeNull();
      expect(scene.getReadbackCounters().normalRefinementReadbackCount).toBe(0);
      expect(scene.getReadbackCounters().recoveryCpuRebuildCount).toBe(1);

      const restoredView = scene.getViewState();
      expect(restoredView.position[0]).toBeCloseTo(customView.position[0], 4);
      expect(restoredView.position[1]).toBeCloseTo(customView.position[1], 4);
      expect(restoredView.position[2]).toBeCloseTo(customView.position[2], 4);
      expect(scene.getVisibleBoxIds().has("draft-box-1")).toBe(true);

      const box = {
        center: [0, 0, 1.5] as [number, number, number],
        size: [4, 4, 4] as [number, number, number],
        rotation: [0, 0, 0] as [number, number, number],
      };
      const cpuFit = await scene.fitCuboidLimitsAsync(box, "size", { padding: 0.05 });
      const expectedFit = fitCuboidLimitsCpuFallback(scene.getPointPositions()!, box, "size", {
        padding: 0.05,
      });
      expect(cpuFit?.backend).toBe("cpu");
      expect(cpuFit!.psr.center[0]).toBeCloseTo(expectedFit.psr.center[0], 5);
      expect(cpuFit!.psr.size[2]).toBeCloseTo(expectedFit.psr.size[2], 5);

      scene.applyViewState({
        position: [0, 0, 8],
        target: [0, 0, 1],
        up: [0, 1, 0],
        mode: "orbit",
      });
      const picked = scene.pickPoint(400, 300);
      expect(picked).not.toBeNull();
      expect(picked!.pointIndex).toBeNull();

      expect(scene.getTriViewOverviewBox()).not.toBeNull();
      const projected = scene.selectPointsInScreenRect(0, 0, 800, 600);
      expect(projected).not.toBeNull();
      expect(projected!.length).toBeGreaterThan(0);

      const depthRaster = buildDepthRaster(
        scene.getPointPositions()!,
        {
          extrinsic: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 5, 0, 0, 0, 1],
          intrinsic: [400, 0, 320, 0, 400, 240, 0, 0, 1],
        },
        640,
        480,
      );
      expect(Number.isFinite(depthRaster.minDepth)).toBe(true);
      expect(harness.getMapAsyncCallsAfterLoss()).toBe(0);
    } finally {
      scene.dispose();
    }
  });

  it("discards late octree refinement on task switch and recovers cleanly when device is lost mid-refinement", async () => {
    const harness = createRecoveryWebGpuHarness();
    const runtime = getWorkbenchGpuRuntime();
    let gpuLost = false;
    vi.spyOn(runtime, "getActiveSession").mockImplementation(() =>
      gpuLost ? null : harness.session,
    );
    vi.spyOn(runtime, "acquireSession").mockImplementation(async () =>
      gpuLost ? null : harness.session,
    );
    vi.spyOn(runtime, "isCurrentSession").mockImplementation(
      (s) => !gpuLost && s === harness.session,
    );
    mockCreatePointCloudRenderer.mockImplementation(async (opts) => {
      harness.setOnDeviceLost(opts.onDeviceLost);
      return harness.makeSurface("webgpu");
    });

    const taskA = makeTwoLevelOctreeFixture("octree-refine-task-a", 0);
    const taskB = makeTwoLevelOctreeFixture("octree-refine-task-b", 30);

    let releaseChildA!: () => void;
    let childARequested = false;
    const fetchA = makeRangeFetch(taskA.combined, async (start) => {
      if (start > 0) {
        childARequested = true;
        await new Promise<void>((resolve) => {
          releaseChildA = resolve;
        });
      }
      return null;
    });

    const scene = await PointCloudScene.create(makeContainer(), { rendererMode: "webgpu" });
    try {
      const onRefinedA = vi.fn();
      await scene.loadOctreeLodManifest(taskA.manifest, {
        fetchImpl: fetchA,
        onRefined: onRefinedA,
      });
      scene.applyViewState({
        position: [0, -2, 2],
        target: [0, 0, 1.5],
        up: [0, 0, 1],
        mode: "orbit",
      });
      const refinePending = scene.refineOctreeLodForCurrentView();
      await waitFor(() => expect(childARequested).toBe(true));

      await scene.loadOctreeLodManifest(taskB.manifest, {
        fetchImpl: makeRangeFetch(taskB.combined),
      });
      releaseChildA();
      await expect(refinePending).resolves.toBeNull();
      expect(onRefinedA).not.toHaveBeenCalled();
      expect(scene.getPointVersion()?.sourceIdentity).toBe("octree-refine-task-b");
    } finally {
      scene.dispose();
    }

    const harness2 = createRecoveryWebGpuHarness();
    gpuLost = false;
    vi.spyOn(runtime, "getActiveSession").mockImplementation(() =>
      gpuLost ? null : harness2.session,
    );
    vi.spyOn(runtime, "acquireSession").mockImplementation(async () =>
      gpuLost ? null : harness2.session,
    );
    vi.spyOn(runtime, "isCurrentSession").mockImplementation(
      (s) => !gpuLost && s === harness2.session,
    );
    mockCreatePointCloudRenderer.mockImplementation(async (opts) => {
      harness2.setOnDeviceLost(opts.onDeviceLost);
      return harness2.makeSurface("webgpu");
    });

    const taskC = makeTwoLevelOctreeFixture("octree-refine-loss", 0);
    let releaseChildC!: () => void;
    let childCRequested = false;
    const fetchC = makeRangeFetch(taskC.combined, async (start) => {
      if (start > 0 && !childCRequested) {
        childCRequested = true;
        await new Promise<void>((resolve) => {
          releaseChildC = resolve;
        });
      }
      return null;
    });

    const scene2 = await PointCloudScene.create(makeContainer(), { rendererMode: "webgpu" });
    try {
      const onRefinedC = vi.fn();
      await scene2.loadOctreeLodManifest(taskC.manifest, {
        fetchImpl: fetchC,
        onRefined: onRefinedC,
      });
      scene2.applyViewState({
        position: [0, -2, 2],
        target: [0, 0, 1.5],
        up: [0, 0, 1],
        mode: "orbit",
      });
      const refineInFlight = scene2.refineOctreeLodForCurrentView();
      await waitFor(() => expect(childCRequested).toBe(true));

      gpuLost = true;
      harness2.markDeviceLost();
      const recoverPromise = scene2.recoverFromDeviceLoss("lost-during-refinement");
      releaseChildC();

      await expect(refineInFlight).resolves.toBeNull();
      const recovered = await recoverPromise;
      expect(recovered.kind).toBe("ready");
      expect(onRefinedC).not.toHaveBeenCalled();
      expect(harness2.getMapAsyncCallsAfterLoss()).toBe(0);

      const postLossRefine = await scene2.refineOctreeLodForCurrentView();
      expect(postLossRefine?.unpackBackend).toBe("cpu");
      expect(harness2.getMapAsyncCallsAfterLoss()).toBe(0);
    } finally {
      scene2.dispose();
    }
  });

  it("discards late cuboid fit and disc selection on task switch or device loss, blocks writes while recovering, and restores PCD region-grow & fit on CPU", async () => {
    const harness = createRecoveryWebGpuHarness({
      deferFitMapAsync: true,
      deferBrushMapAsync: true,
    });
    const runtime = getWorkbenchGpuRuntime();
    let gpuLost = false;
    vi.spyOn(runtime, "getActiveSession").mockImplementation(() =>
      gpuLost ? null : harness.session,
    );
    vi.spyOn(runtime, "acquireSession").mockImplementation(async () =>
      gpuLost ? null : harness.session,
    );
    vi.spyOn(runtime, "isCurrentSession").mockImplementation(
      (s) => !gpuLost && s === harness.session,
    );
    mockCreatePointCloudRenderer.mockImplementation(async (opts) => {
      harness.setOnDeviceLost(opts.onDeviceLost);
      return harness.makeSurface("webgpu");
    });

    const pcdA = new Float32Array([0.0, 0.0, 1.0, 0.2, 0.0, 1.0, 0.4, 0.0, 1.0, 0.2, 0.2, 1.1]);
    const pcdB = new Float32Array([10.0, 10.0, 2.0, 10.2, 10.0, 2.0, 10.4, 10.0, 2.0]);
    mockLoadTimedDecodedPointCloudFrame
      .mockResolvedValueOnce(makePcdFrame(pcdA, 2, 0))
      .mockResolvedValueOnce(makePcdFrame(pcdB, 1, 0));

    const scene = await PointCloudScene.create(makeContainer(), { rendererMode: "webgpu" });
    try {
      await scene.loadPcd("mock://task-a.pcd");
      const box = {
        center: [0.2, 0.0, 1.0] as [number, number, number],
        size: [2, 2, 2] as [number, number, number],
        rotation: [0, 0, 0] as [number, number, number],
      };

      const pendingFit = scene.fitCuboidLimitsAsync(box, "size", { padding: 0.05 });
      await waitFor(() =>
        expect(harness.pendingMaps.some((m) => m.label === "cuboid-fit-readback")).toBe(true),
      );

      await scene.loadPcd("mock://task-b.pcd");
      harness.resolvePendingMaps();
      await expect(pendingFit).resolves.toBeNull();
      expect(scene.getPointVersion()?.sourceIdentity).toBe("mock://task-b.pcd");
    } finally {
      scene.dispose();
    }

    const harness2 = createRecoveryWebGpuHarness({
      deferFitMapAsync: true,
      deferBrushMapAsync: true,
    });
    gpuLost = false;
    vi.spyOn(runtime, "getActiveSession").mockImplementation(() =>
      gpuLost ? null : harness2.session,
    );
    vi.spyOn(runtime, "acquireSession").mockImplementation(async () =>
      gpuLost ? null : harness2.session,
    );
    vi.spyOn(runtime, "isCurrentSession").mockImplementation(
      (s) => !gpuLost && s === harness2.session,
    );
    mockCreatePointCloudRenderer.mockImplementation(async (opts) => {
      harness2.setOnDeviceLost(opts.onDeviceLost);
      return harness2.makeSurface("webgpu");
    });
    mockLoadTimedDecodedPointCloudFrame.mockResolvedValue(makePcdFrame(pcdA, 2, 0));

    const scene2 = await PointCloudScene.create(makeContainer(), { rendererMode: "webgpu" });
    try {
      await scene2.loadPcd("mock://pcd-tool-loss.pcd");
      scene2.applyViewState({
        position: [0.2, 0.0, 8],
        target: [0.2, 0.0, 1.0],
        up: [0, 1, 0],
        mode: "orbit",
      });
      scene2.highlightPointMask([0, 2]);
      const box = {
        center: [0.2, 0.0, 1.0] as [number, number, number],
        size: [2, 2, 2] as [number, number, number],
        rotation: [0, 0, 0] as [number, number, number],
      };

      const inFlightFit = scene2.fitCuboidLimitsAsync(box, "size", { padding: 0.05 });
      const inFlightDisc = scene2.selectPointMaskInScreenDiscAsync(400, 300, 120);
      await waitFor(() =>
        expect(harness2.pendingMaps.some((m) => m.label === "cuboid-fit-readback")).toBe(true),
      );

      gpuLost = true;
      harness2.markDeviceLost();
      scene2.invalidateGpuHandlesForDeviceLoss("lost-during-tool-compute");

      expect(scene2.getRecoveryState()?.kind).toBe("recovering");
      expect(scene2.isPointWriteBlocked()).toBe(true);
      expect(scene2.getPointMaskSourceGeneration()).toBeNull();
      expect(scene2.pickPoint(400, 300)).toBeNull();
      expect(scene2.regionGrowPointMaskAt(400, 300)).toBeNull();
      await expect(scene2.fitCuboidLimitsAsync(box, "size")).resolves.toBeNull();

      harness2.resolvePendingMaps();
      await expect(inFlightFit).resolves.toBeNull();
      await expect(inFlightDisc).resolves.toBeNull();
      expect(harness2.getMapAsyncCallsAfterLoss()).toBe(0);

      const recovered = await scene2.recoverFromDeviceLoss("lost-during-tool-compute");
      expect(recovered.kind).toBe("ready");
      expect(scene2.isPointWriteBlocked()).toBe(false);
      expect(scene2.getPointMaskSourceGeneration()).not.toBeNull();
      expect(
        Array.from(scene2.getPointsGeometry()!.getAttribute("pointSelection").array).slice(0, 4),
      ).toEqual([1, 1, 0, 0]);

      const postFit = await scene2.fitCuboidLimitsAsync(box, "size", { padding: 0.05 });
      expect(postFit?.backend).toBe("cpu");
      expect(postFit!.psr.size[0]).toBeCloseTo(0.5, 4);

      const grown = scene2.regionGrowPointMaskAt(400, 300, { radiusM: 0.5 });
      expect(grown).not.toBeNull();
      expect(grown!.decimateStride).toBe(2);
      expect(grown!.pointIndices).toContain(0);
      expect(grown!.pointIndices).toContain(2);

      const postDisc = await scene2.selectPointMaskInScreenDiscAsync(400, 300, 200);
      expect(postDisc).not.toBeNull();
      expect(postDisc!.pointIndices.length).toBeGreaterThan(0);
      expect(harness2.getMapAsyncCallsAfterLoss()).toBe(0);
    } finally {
      scene2.dispose();
    }
  });

  it("handles cache miss + authorized refetch and cache miss + revoked authorization cleanly for both Octree and PCD", async () => {
    const harness = createRecoveryWebGpuHarness();
    const runtime = getWorkbenchGpuRuntime();
    let gpuLost = false;
    vi.spyOn(runtime, "getActiveSession").mockImplementation(() =>
      gpuLost ? null : harness.session,
    );
    vi.spyOn(runtime, "acquireSession").mockImplementation(async () =>
      gpuLost ? null : harness.session,
    );
    vi.spyOn(runtime, "isCurrentSession").mockImplementation(
      (s) => !gpuLost && s === harness.session,
    );
    mockCreatePointCloudRenderer.mockImplementation(async (opts) => {
      harness.setOnDeviceLost(opts.onDeviceLost);
      return harness.makeSurface("webgpu");
    });

    const octree = makeTwoLevelOctreeFixture("octree-cache-miss", 0);
    let allowAuthorizedFetch = true;
    const dynamicFetch = makeRangeFetch(octree.combined, () => {
      if (!allowAuthorizedFetch) {
        return new Response("Forbidden", { status: 403 });
      }
      return null;
    });

    const scene = await PointCloudScene.create(makeContainer(), { rendererMode: "webgpu" });
    try {
      await scene.loadOctreeLodManifest(octree.manifest, { fetchImpl: dynamicFetch });
      scene.evictRecoveryCache();
      gpuLost = true;
      harness.markDeviceLost();

      const okState = await scene.recoverFromDeviceLoss("cache-miss-authorized");
      expect(okState.kind).toBe("ready");
      expect(scene.getPointPositions()?.length).toBe(12);
      expect(harness.getMapAsyncCallsAfterLoss()).toBe(0);

      scene.evictRecoveryCache();
      allowAuthorizedFetch = false;
      useAuthStore.getState().logout();

      const revokedState = await scene.recoverFromDeviceLoss("cache-miss-revoked");
      expect(revokedState.kind).toBe("source-unavailable");
      expect(scene.getPointPositions()).toBeNull();
      expect(scene.getPointVersion()).toBeNull();
      expect(scene.isPointWriteBlocked()).toBe(true);
      expect(scene.pickPoint(400, 300)).toBeNull();
      await expect(
        scene.fitCuboidLimitsAsync(
          { center: [0, 0, 1], size: [4, 4, 4], rotation: [0, 0, 0] },
          "size",
        ),
      ).resolves.toBeNull();
    } finally {
      scene.dispose();
    }

    setSignedInUser("user-b", "tok-b");
    gpuLost = false;
    const pcdData = new Float32Array([0, 0, 1, 1, 0, 1, 0, 1, 1]);
    mockLoadTimedDecodedPointCloudFrame
      .mockResolvedValueOnce(makePcdFrame(pcdData, 1, 0))
      .mockResolvedValueOnce(makePcdFrame(pcdData, 1, 0))
      .mockRejectedValueOnce(new Error("HTTP 403 Forbidden"));

    const pcdScene = await PointCloudScene.create(makeContainer(), { rendererMode: "webgpu" });
    try {
      await pcdScene.loadPcd("mock://auth-check.pcd");
      pcdScene.evictRecoveryCache();
      gpuLost = true;
      harness.markDeviceLost();

      const refetched = await pcdScene.recoverFromDeviceLoss("pcd-cache-miss-ok");
      expect(refetched.kind).toBe("ready");
      expect(pcdScene.getPointPositions()?.length).toBe(9);

      pcdScene.evictRecoveryCache();
      const denied = await pcdScene.recoverFromDeviceLoss("pcd-cache-miss-403");
      expect(denied.kind).toBe("source-unavailable");
      if (denied.kind === "source-unavailable") {
        expect(denied.reason).toContain("403");
      }
      expect(pcdScene.getPointPositions()).toBeNull();
      expect(pcdScene.getPointMaskSourceGeneration()).toBeNull();
      expect(pcdScene.isPointWriteBlocked()).toBe(true);
    } finally {
      pcdScene.dispose();
    }
  });

  it("exposes recoveryState and source-unavailable errors in usePointCloudScene across WebGPU device loss fallback", async () => {
    const harness = createRecoveryWebGpuHarness();
    const runtime = getWorkbenchGpuRuntime();
    vi.spyOn(runtime, "getActiveSession").mockReturnValue(harness.session);
    vi.spyOn(runtime, "acquireSession").mockResolvedValue(harness.session);
    vi.spyOn(runtime, "isCurrentSession").mockImplementation((s) => s === harness.session);

    mockCreatePointCloudRenderer.mockImplementation(async (opts) => {
      if (opts.mode === "webgpu") {
        harness.setOnDeviceLost(opts.onDeviceLost);
        return harness.makeSurface("webgpu");
      }
      return harness.makeSurface("webgl2-fallback");
    });

    const pcdPositions = new Float32Array([0, 0, 1, 1, 0, 1, 0, 1, 1]);
    mockLoadTimedDecodedPointCloudFrame.mockResolvedValue(makePcdFrame(pcdPositions, 1, 0));

    const viewport = makeContainer();
    const sceneRef: { current: PointCloudScene | null } = { current: null };
    const boxes: SceneBox[] = [
      {
        id: "kept-box",
        center: [0, 0, 1],
        size: [2, 2, 2],
        rotation: [0, 0, 0],
        color: "#38bdf8",
        selected: true,
      },
    ];

    const { result, unmount } = renderHook(() =>
      usePointCloudScene({
        viewportRef: { current: viewport },
        sceneRef,
        pcdDecimate: 1_500_000,
        rendererMode: "webgpu",
        pointSize: 0.06,
        showGrid: false,
        showAxisGizmo: false,
        cameraDamping: 0,
        persistCameraView: false,
        pointCloudUrl: "https://example.invalid/recovery-hook.pcd",
        continuityKey: "scene-recovery-hook",
        axisConvention: "iso_8855",
        boxes,
        selectedId: "kept-box",
        selectedPsrEditable: true,
        pointcloudCamera: null,
        onWorkbenchLayoutChange: vi.fn(),
        onViewModeChange: vi.fn(),
        onTransformCommit: vi.fn(),
        onTransformPreview: vi.fn(),
      }),
    );

    try {
      await waitFor(() =>
        expect(result.current.loadedPointCloudUrl).toBe(
          "https://example.invalid/recovery-hook.pcd",
        ),
      );
      expect(result.current.recoveryState?.kind).toBe("ready");

      const savedView: PointCloudViewState = {
        position: [2, -5, 3],
        target: [0, 0, 1],
        up: [0, 0, 1],
        mode: "orbit",
      };
      sceneRef.current!.applyViewState(savedView);

      harness.triggerOnDeviceLost("gpu-reset");

      await waitFor(() =>
        expect(result.current.rendererStatus?.actualBackend).toBe("webgl2-fallback"),
      );
      await waitFor(() => expect(result.current.recoveryState?.kind).toBe("ready"));

      expect(result.current.loadError).toBeNull();
      expect(sceneRef.current!.getPointPositions()?.length).toBe(9);
      expect(sceneRef.current!.getViewState().position[0]).toBeCloseTo(2, 4);
      expect(sceneRef.current!.getVisibleBoxIds().has("kept-box")).toBe(true);
      expect(harness.getMapAsyncCallsAfterLoss()).toBe(0);

      sceneRef.current!.evictRecoveryCache();
      mockLoadTimedDecodedPointCloudFrame.mockRejectedValueOnce(new Error("HTTP 403 Forbidden"));
      await sceneRef.current!.recoverFromDeviceLoss("second-loss-revoked");

      await waitFor(() => expect(result.current.recoveryState?.kind).toBe("source-unavailable"));
      expect(result.current.loadError).toContain("403");
      expect(result.current.stats).toBeNull();
      expect(result.current.loadedPointCloudUrl).toBeNull();
      expect(sceneRef.current!.getPointPositions()).toBeNull();
    } finally {
      unmount();
    }
  });

  it("recovers picking, tri-view, depth raster, and cuboid fit from retained compressed nodes when device is lost after zero-readback refinement without prior CPU materialization", async () => {
    const harness = createRecoveryWebGpuHarness();
    const runtime = getWorkbenchGpuRuntime();
    let gpuLost = false;
    vi.spyOn(runtime, "getActiveSession").mockImplementation(() =>
      gpuLost ? null : harness.session,
    );
    vi.spyOn(runtime, "acquireSession").mockImplementation(async () =>
      gpuLost ? null : harness.session,
    );
    vi.spyOn(runtime, "isCurrentSession").mockImplementation(
      (s) => !gpuLost && s === harness.session,
    );
    mockCreatePointCloudRenderer.mockImplementation(async (opts) => {
      harness.setOnDeviceLost(opts.onDeviceLost);
      return harness.makeSurface("webgpu");
    });

    const octree = makeTwoLevelOctreeFixture("octree-zero-readback-loss", 0);
    const scene = await PointCloudScene.create(makeContainer(), { rendererMode: "webgpu" });
    try {
      await scene.loadOctreeLodManifest(octree.manifest, {
        fetchImpl: makeRangeFetch(octree.combined),
      });
      expect(scene.isCpuPointDataMaterialized()).toBe(false);
      expect(scene.getReadbackCounters()).toMatchObject({
        normalRefinementReadbackCount: 0,
        toolExplicitReadbackCount: 0,
        diagnosticReadbackCount: 0,
        recoveryCpuRebuildCount: 0,
        directGpuUnpackCount: 1,
        cpuMaterializationCount: 0,
      });

      scene.applyViewState({
        position: [0, -2, 2],
        target: [0, 0, 1.5],
        up: [0, 0, 1],
        mode: "orbit",
      });
      const refined = await scene.refineOctreeLodForCurrentView();
      expect(refined?.unpackBackend).toBe("webgpu");
      expect(refined?.activeNodeCount).toBe(2);
      expect(scene.isCpuPointDataMaterialized()).toBe(false);
      expect(scene.getReadbackCounters()).toMatchObject({
        normalRefinementReadbackCount: 0,
        directGpuUnpackCount: 2,
        cpuMaterializationCount: 0,
      });

      const totalMapAsyncBeforeLoss = harness.createdBuffers.reduce(
        (sum, b) => sum + b.mapAsyncCalls,
        0,
      );
      expect(totalMapAsyncBeforeLoss).toBe(0);

      gpuLost = true;
      harness.markDeviceLost();
      const recovered = await scene.recoverFromDeviceLoss("lost-after-zero-readback-refine");
      expect(recovered.kind).toBe("ready");
      expect(harness.getMapAsyncCallsAfterLoss()).toBe(0);
      expect(scene.getReadbackCounters()).toMatchObject({
        normalRefinementReadbackCount: 0,
        recoveryCpuRebuildCount: 1,
      });
      expect(scene.getPointPositions()?.length).toBe(24);

      const box = {
        center: [0, 0, 1.5] as [number, number, number],
        size: [4, 4, 4] as [number, number, number],
        rotation: [0, 0, 0] as [number, number, number],
      };
      const cpuFit = await scene.fitCuboidLimitsAsync(box, "size", { padding: 0.05 });
      expect(cpuFit?.backend).toBe("cpu");
      expect(scene.getReadbackCounters().toolExplicitReadbackCount).toBe(0);

      scene.applyViewState({
        position: [0, 0, 8],
        target: [0, 0, 1],
        up: [0, 1, 0],
        mode: "orbit",
      });
      const picked = scene.pickPoint(400, 300);
      expect(picked).not.toBeNull();
      expect(picked!.pointIndex).toBeNull();

      scene.setTriViewBox(box);
      expect(scene.getTriViewOverviewBox()).not.toBeNull();

      const depthRaster = buildDepthRaster(
        scene.getPointPositions()!,
        {
          extrinsic: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 5, 0, 0, 0, 1],
          intrinsic: [400, 0, 320, 0, 400, 240, 0, 0, 1],
        },
        640,
        480,
      );
      expect(Number.isFinite(depthRaster.minDepth)).toBe(true);
      expect(harness.getMapAsyncCallsAfterLoss()).toBe(0);
    } finally {
      scene.dispose();
    }
  });

  it("discards Frame A octree recovery transfer on device loss during A -> B frame switch under shared continuityKey and loads Frame B points", async () => {
    const harness = createRecoveryWebGpuHarness();
    const runtime = getWorkbenchGpuRuntime();
    let gpuLost = false;
    vi.spyOn(runtime, "getActiveSession").mockImplementation(() =>
      gpuLost ? null : harness.session,
    );
    vi.spyOn(runtime, "acquireSession").mockImplementation(async () =>
      gpuLost ? null : harness.session,
    );
    vi.spyOn(runtime, "isCurrentSession").mockImplementation(
      (s) => !gpuLost && s === harness.session,
    );

    mockCreatePointCloudRenderer.mockImplementation(async (opts) => {
      if (opts.mode === "webgpu") {
        harness.setOnDeviceLost(opts.onDeviceLost);
        return harness.makeSurface("webgpu");
      }
      return harness.makeSurface("webgl2-fallback");
    });

    const frameA = makeTwoLevelOctreeFixture("octree-frame-a", 0);
    const frameB = makeTwoLevelOctreeFixture("octree-frame-b", 50);
    const frameAUrl = "https://example.invalid/frame-a.pcd";
    const frameALodUrl = "https://example.invalid/frame-a.lod.json";
    const frameBUrl = "https://example.invalid/frame-b.pcd";
    const frameBLodUrl = "https://example.invalid/frame-b.lod.json";

    let frameBManifestAttempts = 0;
    let frameBFirstFetchStarted = false;
    let releaseFrameBSecondFetch!: () => void;
    let frameBSecondFetchStarted = false;

    const makeLodFetch = (
      fixture: ReturnType<typeof makeTwoLevelOctreeFixture>,
      isFrameB: boolean,
    ) => {
      const rangeFetch = makeRangeFetch(fixture.combined);
      return vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith(".lod.json")) {
          if (isFrameB) {
            frameBManifestAttempts += 1;
            const attempt = frameBManifestAttempts;
            if (attempt === 1) {
              frameBFirstFetchStarted = true;
              return await new Promise<Response>((_resolve, reject) => {
                init?.signal?.addEventListener(
                  "abort",
                  () => reject(new DOMException("Aborted", "AbortError")),
                  { once: true },
                );
              });
            }
            frameBSecondFetchStarted = true;
            await new Promise<void>((resolve) => {
              releaseFrameBSecondFetch = resolve;
            });
          }
          return new Response(JSON.stringify(fixture.manifest), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return rangeFetch(input, init);
      });
    };

    mockCreateTaskPointCloudLodFetcher.mockImplementation((manifestUrl: string) =>
      manifestUrl === frameALodUrl ? makeLodFetch(frameA, false) : makeLodFetch(frameB, true),
    );

    const viewport = makeContainer();
    const sceneRef: { current: PointCloudScene | null } = { current: null };

    const baseProps = {
      viewportRef: { current: viewport },
      sceneRef,
      pcdDecimate: 1_500_000,
      rendererMode: "webgpu" as const,
      pointSize: 0.06,
      showGrid: false,
      showAxisGizmo: false,
      cameraDamping: 0,
      persistCameraView: false,
      continuityKey: "scene-shared-continuity",
      axisConvention: "iso_8855" as const,
      boxes: [] as SceneBox[],
      selectedId: null,
      selectedPsrEditable: false,
      pointcloudCamera: null,
      onWorkbenchLayoutChange: vi.fn(),
      onViewModeChange: vi.fn(),
      onTransformCommit: vi.fn(),
      onTransformPreview: vi.fn(),
    };

    const { result, rerender, unmount } = renderHook(
      (props: { pointCloudUrl: string; pointCloudLodUrl: string; pointCloudTaskId: string }) =>
        usePointCloudScene({
          ...baseProps,
          ...props,
        }),
      {
        initialProps: {
          pointCloudUrl: frameAUrl,
          pointCloudLodUrl: frameALodUrl,
          pointCloudTaskId: "task-a",
        },
      },
    );

    try {
      await waitFor(() => expect(result.current.loadedPointCloudUrl).toBe(frameAUrl));
      expect(sceneRef.current!.getPointVersion()?.sourceIdentity).toBe("octree-frame-a");

      rerender({
        pointCloudUrl: frameBUrl,
        pointCloudLodUrl: frameBLodUrl,
        pointCloudTaskId: "task-b",
      });

      await waitFor(() => expect(frameBFirstFetchStarted).toBe(true));
      expect(result.current.isLoading).toBe(true);

      gpuLost = true;
      harness.triggerOnDeviceLost("gpu-reset-during-frame-b");

      await waitFor(() =>
        expect(result.current.rendererStatus?.actualBackend).toBe("webgl2-fallback"),
      );
      await waitFor(() => expect(frameBSecondFetchStarted).toBe(true));
      expect(result.current.loadedPointCloudUrl).not.toBe(frameBUrl);
      expect(sceneRef.current!.getPointVersion()?.sourceIdentity).not.toBe("octree-frame-a");

      releaseFrameBSecondFetch();

      await waitFor(() => expect(result.current.loadedPointCloudUrl).toBe(frameBUrl));
      await waitFor(() => expect(result.current.recoveryState?.kind).toBe("ready"));
      expect(sceneRef.current!.getPointVersion()?.sourceIdentity).toBe("octree-frame-b");

      const frameBPositions = sceneRef.current!.getPointPositions();
      expect(frameBPositions).not.toBeNull();
      expect(frameBPositions!.length).toBeGreaterThanOrEqual(12);
      for (let i = 0; i < frameBPositions!.length; i += 3) {
        expect(frameBPositions![i]).toBeGreaterThan(40);
      }
    } finally {
      unmount();
    }
  });

  it("emits monotonic pointCloudCommitRevision on WebGL2 fallback across PCD, octree, recovery, and retire", async () => {
    const harness = createRecoveryWebGpuHarness();
    mockCreatePointCloudRenderer.mockResolvedValue(harness.makeSurface("webgl2-fallback"));

    const pcdA = new Float32Array([0, 0, 1, 1, 0, 1, 0, 1, 1]);
    const pcdB = new Float32Array([5, 0, 1, 6, 0, 1, 7, 0, 1, 8, 0, 1, 9, 0, 1, 10, 0, 1]);
    mockLoadTimedDecodedPointCloudFrame
      .mockResolvedValueOnce(makePcdFrame(pcdA, 1, 0))
      .mockResolvedValueOnce(makePcdFrame(pcdB, 1, 0));

    const scene = await PointCloudScene.create(makeContainer(), {
      rendererMode: "webgl2-fallback",
    });
    try {
      const revisions: number[] = [];
      const unsub = scene.subscribePointCloudCommit((rev) => revisions.push(rev));

      await scene.loadPcd("mock://fallback-a.pcd");
      expect(revisions).toHaveLength(1);
      expect(scene.getPointPositions()?.length).toBe(9);

      await scene.loadPcd("mock://fallback-b.pcd");
      expect(revisions).toHaveLength(2);
      expect(revisions[1]).toBeGreaterThan(revisions[0]);
      expect(scene.getPointPositions()?.length).toBe(18);

      const octree = makeTwoLevelOctreeFixture("fallback-octree", 20);
      await scene.loadOctreeLodManifest(octree.manifest, {
        fetchImpl: makeRangeFetch(octree.combined),
      });
      expect(revisions).toHaveLength(3);
      expect(revisions[2]).toBeGreaterThan(revisions[1]);

      scene.retirePointCloud();
      expect(revisions).toHaveLength(4);
      expect(revisions[3]).toBeGreaterThan(revisions[2]);
      expect(scene.getPointPositions()).toBeNull();

      unsub();
    } finally {
      scene.dispose();
    }
  });
});
