import { afterEach, describe, expect, it, vi } from "vitest";
import type { SensorCalibration } from "@/types";
import { psrToCorners } from "../stages/three-d/geometry/box3d";
import { BOX_EDGES } from "../stages/three-d/geometry/projection";
import type { SceneBox } from "../stages/three-d/PointCloudScene";
import {
  buildMulticamProjection3dFixture,
  compute3dMulticamProjectionReference,
} from "./__fixtures__/visualOracleFixtures";
import {
  CAMERA_DISTORTION_MODEL,
  CAMERA_PROJECTION_NEAR_PLANE_Z,
  CAMERA_PROJECTION_UNIFORM_BYTES,
  Camera3DProjectionGpuPass,
  SEGMENTS_PER_BOX_FULL,
  clipAndProjectWorldSegmentCpu,
  computePointProjectionStride,
  pickNearClippedProjectedBox,
  projectWorldPointCpu,
} from "./Camera3DProjectionGpuPass";
import type { GpuCoreReadySession, GpuSessionResourceHost } from "./gpuDeviceSessionCore";
import {
  SharedCameraThumbnailProjector,
  resetSharedCameraThumbnailProjectorForTest,
} from "./sharedCameraThumbnailProjector";
import type { SharedPointPositionSnapshot } from "./sharedPointPositionBuffer";
import type { WorkbenchGpuReadySession, WorkbenchGpuRuntime } from "./runtime";

interface FakeBuffer {
  readonly label: string;
  readonly size: number;
  readonly usage: number;
  destroyed: boolean;
  writes: Array<{ offset: number; data: Uint8Array }>;
  destroy: () => void;
}

function createFakeGpuSession() {
  const buffers: FakeBuffer[] = [];
  const bindGroupEntries: Array<readonly GPUBindGroupEntry[]> = [];
  const drawCalls: Array<{ vertexCount: number; instanceCount: number }> = [];
  let configureContextCalls = 0;

  const device = {
    limits: {
      maxStorageBufferBindingSize: 256 * 1024 * 1024,
      maxBufferSize: 256 * 1024 * 1024,
    },
    createBuffer: vi.fn((desc: GPUBufferDescriptor) => {
      const buf: FakeBuffer = {
        label: desc.label ?? "",
        size: desc.size,
        usage: desc.usage,
        destroyed: false,
        writes: [],
        destroy() {
          buf.destroyed = true;
        },
      };
      buffers.push(buf);
      return buf as unknown as GPUBuffer;
    }),
    createShaderModule: vi.fn(() => ({}) as GPUShaderModule),
    createBindGroupLayout: vi.fn(() => ({}) as GPUBindGroupLayout),
    createPipelineLayout: vi.fn(() => ({}) as GPUPipelineLayout),
    createRenderPipeline: vi.fn(() => ({}) as GPURenderPipeline),
    createBindGroup: vi.fn((desc: GPUBindGroupDescriptor) => {
      bindGroupEntries.push(Array.from(desc.entries));
      return {} as GPUBindGroup;
    }),
    createCommandEncoder: vi.fn(() => ({
      beginRenderPass: vi.fn(() => ({
        setPipeline: vi.fn(),
        setBindGroup: vi.fn(),
        draw: vi.fn((vertexCount: number, instanceCount = 1) => {
          drawCalls.push({ vertexCount, instanceCount });
        }),
        end: vi.fn(),
      })),
      finish: vi.fn(() => ({}) as GPUCommandBuffer),
    })),
    queue: {
      writeBuffer: vi.fn(
        (
          buffer: GPUBuffer,
          bufferOffset: number,
          data: BufferSource,
          dataOffset = 0,
          size?: number,
        ) => {
          const fake = buffer as unknown as FakeBuffer;
          const bytes =
            data instanceof ArrayBuffer
              ? new Uint8Array(data, dataOffset, size ?? data.byteLength - dataOffset)
              : new Uint8Array(
                  data.buffer,
                  data.byteOffset + dataOffset,
                  size ?? data.byteLength - dataOffset,
                );
          fake.writes.push({ offset: bufferOffset, data: bytes.slice() });
        },
      ),
      submit: vi.fn(),
      onSubmittedWorkDone: vi.fn(async () => {}),
    },
  } as unknown as GPUDevice;

  const root = {
    configureContext: vi.fn(() => {
      configureContextCalls += 1;
      return {
        getCurrentTexture: vi.fn(() => ({ createView: vi.fn(() => ({}) as GPUTextureView) })),
      } as unknown as GPUCanvasContext;
    }),
    unwrap: vi.fn((x: unknown) => x),
  };

  let trackedBytes = 0;
  let activeHandles = 0;
  const runtime: GpuSessionResourceHost = {
    registerTileAtlas: vi.fn(() => ({ syncBytes: vi.fn(), dispose: vi.fn() })),
    registerBuffers: vi.fn(() => {
      activeHandles += 1;
      let handleBytes = 0;
      let disposed = false;
      return {
        sync: vi.fn((alloc: { bytes: number }) => {
          if (disposed) return;
          trackedBytes += alloc.bytes - handleBytes;
          handleBytes = alloc.bytes;
        }),
        dispose: vi.fn(() => {
          if (disposed) return;
          disposed = true;
          trackedBytes -= handleBytes;
          handleBytes = 0;
          activeHandles -= 1;
        }),
      };
    }),
    recordFrameTelemetry: vi.fn(),
    recordVideoExternalTelemetry: vi.fn(),
    recordPickTelemetry: vi.fn(),
  };

  const session = {
    device,
    root,
    domain: "3d-multimodal" as const,
    generation: 7,
    preferredFormat: "bgra8unorm" as GPUTextureFormat,
    adapterInfo: {
      vendor: "nvidia",
      architecture: "ampere",
      device: "RTX 3090",
      description: "RTX 3090",
      isFallbackAdapter: false,
    },
    hasTimestampQuery: true,
  } as unknown as GpuCoreReadySession;

  return {
    device,
    root,
    runtime,
    session,
    buffers,
    bindGroupEntries,
    drawCalls,
    getTrackedBytes: () => trackedBytes,
    getActiveHandles: () => activeHandles,
    getConfigureContextCalls: () => configureContextCalls,
  };
}

function makeFakeSharedSnapshot(
  device: GPUDevice,
  pointCount: number,
): SharedPointPositionSnapshot {
  const sharedGpuBuffer = {
    label: "pointcloud-shared-positions-vec4",
    size: pointCount * 16,
    usage: 0x00ac,
    destroy: vi.fn(),
  } as unknown as GPUBuffer;
  return {
    resourceId: Symbol("shared-points"),
    sessionGeneration: 7,
    generation: 1,
    sceneGeneration: 1,
    pointVersion: 1,
    sourceKind: "octree",
    sourceKey: "octree:1",
    sourceIdentity: "fp-1",
    activeNodeIds: ["r"],
    pointIndexStride: 1,
    buffer: sharedGpuBuffer,
    colorBuffer: null,
    hasDirectColors: false,
    device,
    pointCount,
    capacityPoints: pointCount,
    byteLength: pointCount * 16,
    colorByteLength: 0,
    uploadCount: 1,
    gpuDirectWriteCount: 1,
  };
}

afterEach(() => {
  resetSharedCameraThumbnailProjectorForTest();
  vi.clearAllMocks();
});

describe("Camera3DProjectionGpuPass", () => {
  it("binds the exact SharedPointPositionBuffer with zero 10k cap, deduplicated VRAM, and 0 B on dispose", () => {
    const fake = createFakeGpuSession();
    const pass = new Camera3DProjectionGpuPass(fake.runtime, fake.session, {
      domain: "3d-multimodal",
    });

    const fixture = buildMulticamProjection3dFixture();
    const snapshot = makeFakeSharedSnapshot(fake.device, 720_000);

    pass.syncScene({
      calibration: fixture.calibration,
      imageWidth: fixture.width,
      imageHeight: fixture.height,
      boxes: fixture.boxes,
      highlightedIds: new Set([fixture.boxes[0].id]),
      showBoxes: true,
      sharedPointSnapshot: snapshot,
      pointDensity: 100,
    });

    expect(pass.getBoundPointBuffer()).toBe(snapshot.buffer);
    const stats = pass.getStats();
    expect(stats.sharedPointCount).toBe(720_000);
    expect(stats.pointStride).toBe(1);
    expect(stats.drawnPointCount).toBe(720_000);
    expect(stats.boxSegmentCount).toBe(fixture.boxes.length * SEGMENTS_PER_BOX_FULL);

    expect(pass.getAllocatedVramBytes()).toBeLessThan(64 * 1024);
    expect(fake.getTrackedBytes()).toBe(pass.getAllocatedVramBytes());
    expect(fake.getTrackedBytes()).toBeLessThan(snapshot.byteLength);

    const enc = fake.device.createCommandEncoder();
    const ok = pass.encodeStandalonePass(
      enc,
      {} as GPUTextureView,
      { canvasWidth: 640, canvasHeight: 384, dpr: 1, panX: 0, panY: 0, scale: 1 },
      { clear: true },
    );
    expect(ok).toBe(true);
    const lastBindGroup = fake.bindGroupEntries[fake.bindGroupEntries.length - 1];
    expect(lastBindGroup?.[1]?.resource).toEqual({ buffer: snapshot.buffer });
    expect(fake.drawCalls).toEqual([
      { vertexCount: 720_000 * 3, instanceCount: 1 },
      { vertexCount: 6, instanceCount: fixture.boxes.length * SEGMENTS_PER_BOX_FULL },
    ]);

    pass.dispose();
    expect(pass.getAllocatedVramBytes()).toBe(0);
    expect(fake.getTrackedBytes()).toBe(0);
    expect(fake.getActiveHandles()).toBe(0);
    expect(snapshot.buffer.destroy).not.toHaveBeenCalled();
    expect(fake.buffers.every((b) => b.destroyed)).toBe(true);
  });

  it("matches U0 independent CPU pinhole projection & NEAR_PLANE_Z = 0.1 clipping within <= 0.5 px", () => {
    const fixture = buildMulticamProjection3dFixture();
    const u0Ref = compute3dMulticamProjectionReference(fixture);
    expect(u0Ref.nearPlaneIntersectionCount).toBeGreaterThan(0);

    let maxErrorPx = 0;
    let nearClippedEdges = 0;
    for (let bi = 0; bi < fixture.boxes.length; bi += 1) {
      const box = fixture.boxes[bi];
      const corners = psrToCorners(box.center, box.size, box.rotation);
      const gpuSegs = [];
      for (const [ia, ib] of BOX_EDGES) {
        const seg = clipAndProjectWorldSegmentCpu(
          [corners[ia].x, corners[ia].y, corners[ia].z],
          [corners[ib].x, corners[ib].y, corners[ib].z],
          fixture.calibration,
          { nearPlaneZ: CAMERA_PROJECTION_NEAR_PLANE_Z },
        );
        if (seg) {
          if (seg.clippedAtNearPlane) nearClippedEdges += 1;
          gpuSegs.push(seg);
        }
      }
      const refSegs = u0Ref.boxes[bi].segments;
      expect(gpuSegs).toHaveLength(refSegs.length);
      for (let si = 0; si < refSegs.length; si += 1) {
        maxErrorPx = Math.max(
          maxErrorPx,
          Math.abs(gpuSegs[si].u0 - refSegs[si].u0),
          Math.abs(gpuSegs[si].v0 - refSegs[si].v0),
          Math.abs(gpuSegs[si].u1 - refSegs[si].u1),
          Math.abs(gpuSegs[si].v1 - refSegs[si].v1),
        );
      }
    }
    expect(nearClippedEdges).toBe(u0Ref.nearPlaneIntersectionCount);

    for (const pt of u0Ref.visiblePoints) {
      const i3 = pt.index * 3;
      const got = projectWorldPointCpu(
        fixture.positions[i3],
        fixture.positions[i3 + 1],
        fixture.positions[i3 + 2],
        fixture.calibration,
        { nearPlaneZ: CAMERA_PROJECTION_NEAR_PLANE_Z },
      );
      expect(got).not.toBeNull();
      maxErrorPx = Math.max(maxErrorPx, Math.abs(got!.u - pt.u), Math.abs(got!.v - pt.v));
    }
    expect(maxErrorPx).toBeLessThanOrEqual(0.5);
    expect(maxErrorPx).toBeLessThan(1e-3);

    const behindAll = clipAndProjectWorldSegmentCpu([0, 0, -2], [0, 0, -1], {
      extrinsic: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
      intrinsic: [500, 0, 320, 0, 500, 240, 0, 0, 1],
    });
    expect(behindAll).toBeNull();

    const straddle = clipAndProjectWorldSegmentCpu(
      [0, 0, -0.9],
      [1, 0, 0.1],
      {
        extrinsic: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
        intrinsic: [500, 0, 320, 0, 500, 240, 0, 0, 1],
      },
      { nearPlaneZ: 0.1 },
    );
    expect(straddle).not.toBeNull();
    expect(straddle!.clippedAtNearPlane).toBe(true);
    expect(straddle!.u0).toBeCloseTo(320 + (500 * 1) / 0.1, 3);
  });

  it("encodes optional distortion uniform slots and updates live draft slices without rebuilding points", () => {
    const fake = createFakeGpuSession();
    const pass = new Camera3DProjectionGpuPass(fake.runtime, fake.session);
    const calibration: SensorCalibration = {
      extrinsic: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
      intrinsic: [1000, 0, 640, 0, 1000, 360, 0, 0, 1],
    };
    const boxes: SceneBox[] = [
      {
        id: "box-a",
        label: "car",
        color: "#38bdf8",
        selected: true,
        center: [0, 0, 10],
        size: [2, 2, 2],
        rotation: [0, 0, 0],
      },
      {
        id: "box-b",
        label: "truck",
        color: "#22c55e",
        selected: false,
        center: [4, 0, 14],
        size: [3, 2, 2],
        rotation: [0, 0, 0],
      },
    ];
    const snap = makeFakeSharedSnapshot(fake.device, 300_000);
    pass.syncScene({
      calibration,
      distortion: {
        model: CAMERA_DISTORTION_MODEL.PLUMB_BOB,
        k1: -0.12,
        k2: 0.03,
        k3: -0.004,
        k4: 0.01,
        k5: -0.002,
        k6: 0.001,
        p1: 0.0005,
        p2: -0.0004,
      },
      imageWidth: 1280,
      imageHeight: 720,
      boxes,
      highlightedIds: new Set(["box-a"]),
      showBoxes: true,
      sharedPointSnapshot: snap,
      pointDensity: 50,
    });
    expect(computePointProjectionStride(50)).toBe(2);
    expect(pass.getStats().drawnPointCount).toBe(150_000);

    pass.prepareOverlay({
      canvasWidth: 1280,
      canvasHeight: 720,
      dpr: 2,
      panX: 10,
      panY: 20,
      scale: 1.5,
    });

    const uniformBuf = fake.buffers[0];
    expect(uniformBuf.writes.length).toBe(1);
    expect(uniformBuf.writes[0].data.byteLength).toBe(CAMERA_PROJECTION_UNIFORM_BYTES);
    const f32 = new Float32Array(uniformBuf.writes[0].data.buffer);
    const u32 = new Uint32Array(uniformBuf.writes[0].data.buffer);
    expect(f32[15]).toBeCloseTo(0.1, 6);
    expect(f32[24]).toBeCloseTo(-0.12, 6);
    expect(f32[25]).toBeCloseTo(0.03, 6);
    expect(f32[30]).toBeCloseTo(0.0005, 6);
    expect(f32[31]).toBeCloseTo(-0.0004, 6);
    expect(u32[43]).toBe(CAMERA_DISTORTION_MODEL.PLUMB_BOB);

    const boxBuf = fake.buffers[2];
    const writesBeforeDraft = boxBuf.writes.length;
    const updated = pass.updateLiveDraft({
      id: "box-b",
      psr: { center: [6, 0, 14], size: [3, 2, 2], rotation: [0, 0, 0] },
    });
    expect(updated).toBe(true);
    expect(boxBuf.writes.length).toBe(writesBeforeDraft + 1);
    const lastBoxWrite = boxBuf.writes[boxBuf.writes.length - 1];
    expect(lastBoxWrite?.offset).toBe(SEGMENTS_PER_BOX_FULL * 48);
    expect(lastBoxWrite?.data.byteLength).toBe(SEGMENTS_PER_BOX_FULL * 48);
    expect(pass.getBoundPointBuffer()).toBe(snap.buffer);

    expect(
      pickNearClippedProjectedBox(
        boxes,
        { id: "box-b", psr: { center: [6, 0, 14], size: [3, 2, 2], rotation: [0, 0, 0] } },
        calibration,
        640 + (1000 * 6) / 14,
        360,
      ),
    ).toBe("box-b");

    const distorted = projectWorldPointCpu(1, 0.5, 5, calibration, {
      distortion: { model: CAMERA_DISTORTION_MODEL.PLUMB_BOB, k1: -0.2 },
    });
    const linear = projectWorldPointCpu(1, 0.5, 5, calibration);
    expect(distorted).not.toBeNull();
    expect(linear).not.toBeNull();
    expect(distorted!.u).toBeLessThan(linear!.u);

    pass.dispose();
    expect(fake.getTrackedBytes()).toBe(0);
  });

  it("SharedCameraThumbnailProjector uses ONE shared offscreen target across 8 thumbnails and releases to 0 B", async () => {
    const fake = createFakeGpuSession();
    const listeners = new Set<() => void>();
    const retirementHandlers = new Set<() => void>();
    const runtimeMock = {
      ...fake.runtime,
      acquireSession: vi.fn(async () => fake.session as unknown as WorkbenchGpuReadySession),
      isCurrentSession: vi.fn(() => true),
      subscribe: vi.fn((cb: () => void) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      }),
      registerDomainRetirementHandler: vi.fn((_domain: string, cb: () => void) => {
        retirementHandlers.add(cb);
        return () => retirementHandlers.delete(cb);
      }),
    } as unknown as WorkbenchGpuRuntime;

    const fakeOffscreen = { width: 1, height: 1 } as unknown as HTMLCanvasElement;
    const projector = new SharedCameraThumbnailProjector({
      runtime: runtimeMock,
      createOffscreenSurface: () => fakeOffscreen,
    });

    const fixture = buildMulticamProjection3dFixture();
    const snap = makeFakeSharedSnapshot(fake.device, 300_000);
    const releases: Array<() => void> = [];
    const drawImageSpies: Array<ReturnType<typeof vi.fn>> = [];

    for (let i = 0; i < 8; i += 1) {
      releases.push(projector.retain(`cam-${i}`));
    }
    expect(await projector.ensureReady()).toBe(true);
    expect(fake.getConfigureContextCalls()).toBe(1);
    expect(projector.getStats().sharedSurfaceCount).toBe(1);

    for (let i = 0; i < 8; i += 1) {
      const drawImage = vi.fn();
      drawImageSpies.push(drawImage);
      const targetCanvas = {
        width: 0,
        height: 0,
        style: { width: "", height: "" },
        getContext: () => ({
          setTransform: vi.fn(),
          clearRect: vi.fn(),
          drawImage,
        }),
      } as unknown as HTMLCanvasElement;
      projector.enqueue(`cam-${i}`, {
        targetCanvas,
        cssWidth: 240,
        cssHeight: 144,
        dpr: 1,
        imageWidth: fixture.width,
        imageHeight: fixture.height,
        calibration: fixture.calibration,
        boxes: fixture.boxes,
        highlightedIds: new Set(),
        showBoxes: true,
        sharedPointSnapshot: snap,
        pointDensity: 100,
      });
    }

    const flushed = projector.flushBatch();
    expect(flushed).toBe(8);
    expect(fake.getConfigureContextCalls()).toBe(1);
    expect(projector.getStats().sharedSurfaceCount).toBe(1);
    expect(projector.getStats().projectedCount).toBe(8);
    for (const spy of drawImageSpies) {
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith(fakeOffscreen, 0, 0, 240, 144, 0, 0, 240, 144);
    }

    for (const rel of releases) rel();
    expect(projector.getStats().sharedSurfaceCount).toBe(0);
    expect(projector.getStats().ownedVramBytes).toBe(0);
    expect(fake.getTrackedBytes()).toBe(0);
    projector.dispose();
  });
});
