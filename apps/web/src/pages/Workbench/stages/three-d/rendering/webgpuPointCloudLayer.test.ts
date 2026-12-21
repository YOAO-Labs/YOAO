import * as THREE from "three";
import { describe, expect, it, vi } from "vitest";

import { RasterResourceCoordinator } from "../../../stage/shared/rasterResourceCoordinator";
import { WorkbenchGpuRuntime, type WorkbenchGpuReadySession } from "../../../engine-gpu/runtime";
import { SharedPointPositionBuffer } from "../../../engine-gpu/sharedPointPositionBuffer";
import type { PointCloudRenderer } from "./pointCloudRenderer";
import { createWebGpuPointCloudLayer } from "./webgpuPointCloudLayer";

describe("webgpuPointCloudLayer", () => {
  it("creates one sprite instance per point and keeps selection separate from color", () => {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute(
      "position",
      new THREE.Float32BufferAttribute([0, 0, 0, 1, 1, 1, 2, 2, 2], 3),
    );
    geometry.setAttribute(
      "color",
      new THREE.Float32BufferAttribute([0, 0, 1, 0, 1, 0, 1, 0, 0], 3),
    );
    const originalColors = Array.from(geometry.getAttribute("color").array);

    const layer = createWebGpuPointCloudLayer(geometry, {
      pointSize: 0.06,
      sizeAttenuation: true,
      selection: true,
    });
    expect((layer.object as THREE.Sprite).count).toBe(3);
    expect(geometry.getAttribute("position")).toBeInstanceOf(THREE.InstancedBufferAttribute);
    expect(geometry.getAttribute("color")).toBeInstanceOf(THREE.InstancedBufferAttribute);

    layer.setSelection([2], 2);
    expect(Array.from(geometry.getAttribute("pointSelection").array)).toEqual([0, 1, 0]);
    expect(Array.from(geometry.getAttribute("color").array)).toEqual(originalColors);

    expect(
      layer.updatePointData(
        new Float32Array([3, 3, 3, 4, 4, 4]),
        new Float32Array([1, 1, 0, 0, 1, 1]),
      ),
    ).toBe(true);
    expect((layer.object as THREE.Sprite).count).toBe(2);
    expect(geometry.drawRange.count).toBe(2);
    expect(Array.from(geometry.getAttribute("position").array).slice(0, 6)).toEqual([
      3, 3, 3, 4, 4, 4,
    ]);
    layer.setPointCount(0);
    expect((layer.object as THREE.Sprite).count).toBe(0);

    const imageTexture = new THREE.DataTexture(
      new Uint8Array([255, 0, 0, 255]),
      1,
      1,
      THREE.RGBAFormat,
    );
    const depthTexture = new THREE.DataTexture(
      new Float32Array([1]),
      1,
      1,
      THREE.RedFormat,
      THREE.FloatType,
    );
    const material = (layer.object as THREE.Sprite).material;
    const baseNode = (material as unknown as { colorNode: unknown }).colorNode;
    const materialVersion = material.version;
    layer.setCameraColorization([
      {
        texture: imageTexture,
        depthTexture,
        calibration: {
          extrinsic: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
          intrinsic: [1, 0, 0, 0, 1, 0, 0, 0, 1],
        },
        width: 1,
        height: 1,
      },
    ]);
    expect((material as unknown as { colorNode: unknown }).colorNode).toBe(baseNode);
    expect(material.version).toBe(materialVersion);
    expect(layer.updatePointData(new Float32Array(12), new Float32Array(12))).toBe(false);
    layer.setColorAdjust({ contrast: 1.1, brightness: 0.1, gamma: 1.2 });
    layer.setCameraColorization(null);

    layer.dispose();
    imageTexture.dispose();
    depthTexture.dispose();
    geometry.dispose();
  });

  it("wraps tri-view points in a clipping group for WebGPU and its WebGL fallback", () => {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute([0, 0, 0], 3));
    geometry.setAttribute("color", new THREE.Float32BufferAttribute([1, 1, 1], 3));

    const layer = createWebGpuPointCloudLayer(geometry, {
      pointSize: 1,
      sizeAttenuation: false,
      clipping: true,
    });
    const plane = new THREE.Plane(new THREE.Vector3(1, 0, 0), 2);
    layer.setClippingPlanes([plane]);

    expect((layer.object as THREE.Object3D & { isClippingGroup?: boolean }).isClippingGroup).toBe(
      true,
    );
    expect(
      (layer.object as THREE.Object3D & { clippingPlanes?: THREE.Plane[] }).clippingPlanes,
    ).toEqual([plane]);

    layer.dispose();
    geometry.dispose();
  });

  it("toggles sizeAttenuation and changes program cache key for ortho BEV switching", () => {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute([0, 0, 0], 3));
    geometry.setAttribute("color", new THREE.Float32BufferAttribute([1, 1, 1], 3));

    const layer = createWebGpuPointCloudLayer(geometry, {
      pointSize: 0.06,
      sizeAttenuation: true,
    });
    const material = (layer.object as THREE.Sprite).material as THREE.Material & {
      sizeAttenuation?: boolean;
      customProgramCacheKey: () => string;
    };
    const perspKey = material.customProgramCacheKey();
    const versionBefore = material.version;

    layer.setSizeAttenuation(false);
    expect(material.sizeAttenuation).toBe(false);
    expect(material.version).toBeGreaterThan(versionBefore);
    expect(material.customProgramCacheKey()).not.toBe(perspKey);

    layer.setSizeAttenuation(true);
    expect(material.sizeAttenuation).toBe(true);
    expect(material.customProgramCacheKey()).toBe(perspKey);

    layer.dispose();
    geometry.dispose();
  });

  it("binds a shared vec4 GPUBuffer directly without duplicating position memory or destroying the owner buffer", () => {
    const createdBuffers: Array<{ destroy: ReturnType<typeof vi.fn>; size: number }> = [];
    const device = {
      limits: {
        maxStorageBufferBindingSize: 134_217_728,
        maxBufferSize: 268_435_456,
      },
      createBuffer: vi.fn((desc: GPUBufferDescriptor) => {
        const buf = {
          label: desc.label,
          size: desc.size,
          usage: desc.usage,
          destroy: vi.fn(),
        };
        createdBuffers.push(buf);
        return buf as unknown as GPUBuffer;
      }),
      queue: {
        writeBuffer: vi.fn(),
      },
    } as unknown as GPUDevice;
    const runtime = new WorkbenchGpuRuntime({
      coordinator: new RasterResourceCoordinator(),
      gpu: null,
    });
    const session: WorkbenchGpuReadySession = {
      generation: 1,
      workbenchId: "layer-wb",
      domain: "3d-multimodal",
      root: {} as WorkbenchGpuReadySession["root"],
      device,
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

    const shared = new SharedPointPositionBuffer(runtime, session);
    const positions = new Float32Array([0, 0, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const colors = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 1, 1, 0]);
    const snap = shared.uploadFromXyz(positions, {
      sourceKind: "pcd",
      sourceKey: "pcd:1",
      pointCount: 4,
    });
    expect(snap).not.toBeNull();

    const backendMap = new WeakMap<object, { buffer?: GPUBuffer }>();
    const fakeRenderer = {
      backend: {
        isWebGPUBackend: true,
        device,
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
    } as unknown as PointCloudRenderer;

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(positions.slice(), 3));
    geometry.setAttribute("color", new THREE.BufferAttribute(colors.slice(), 3));
    geometry.setDrawRange(0, 4);

    const layer = createWebGpuPointCloudLayer(geometry, {
      pointSize: 0.06,
      sizeAttenuation: true,
      selection: true,
      spreadPointBudget: true,
      sharedPositions: { renderer: fakeRenderer, sharedPositions: shared },
    });

    expect(layer.getSharedPositionBuffer()).toBe(snap!.buffer);
    expect(createdBuffers.length).toBe(1);
    expect(layer.getAllocatedBufferBytes()).toBeLessThan(shared.getAllocatedBytes());

    layer.setPointCount(2);
    expect((layer.object as THREE.Sprite).count).toBe(2);
    layer.setSelection([0, 2], 1);
    expect(
      Array.from(geometry.getAttribute("pointSelection").array).filter((v) => v === 1).length,
    ).toBe(2);

    const nextPositions = new Float32Array([10, 10, 10, 20, 20, 20]);
    const nextColors = new Float32Array([0.5, 0.5, 0.5, 0.2, 0.4, 0.6]);
    shared.uploadFromXyz(nextPositions, {
      sourceKind: "pcd",
      sourceKey: "pcd:2",
      pointCount: 2,
    });
    expect(layer.updatePointData(nextPositions, nextColors)).toBe(true);
    expect(layer.getSharedPositionBuffer()).toBe(snap!.buffer);
    expect((layer.object as THREE.Sprite).count).toBe(2);

    layer.dispose();
    expect(createdBuffers[0].destroy).not.toHaveBeenCalled();
    expect(layer.getSharedPositionBuffer()).toBeNull();

    shared.dispose();
    expect(createdBuffers[0].destroy).toHaveBeenCalledTimes(1);
    expect(runtime.getStatus(true).pointCloudVramBytes).toBe(0);
    geometry.dispose();
  });

  it("maintains exact bidirectional drawSlotMapping and selected point identity before and after spreadPointBudget interleaving", () => {
    const pointCount = 8;
    const stride = 3;
    const positions = new Float32Array(pointCount * 3);
    const colors = new Float32Array(pointCount * 3);
    for (let i = 0; i < pointCount; i += 1) {
      positions[i * 3] = i * 10 + 1;
      positions[i * 3 + 1] = i * 10 + 2;
      positions[i * 3 + 2] = i * 10 + 3;
      colors[i * 3] = i / pointCount;
      colors[i * 3 + 1] = 0.25;
      colors[i * 3 + 2] = 0.75;
    }

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(positions.slice(), 3));
    geometry.setAttribute("color", new THREE.BufferAttribute(colors.slice(), 3));
    geometry.setDrawRange(0, pointCount);

    const layer = createWebGpuPointCloudLayer(geometry, {
      pointSize: 0.06,
      sizeAttenuation: true,
      selection: true,
      spreadPointBudget: true,
    });

    const targetLogicalIndex = 5;
    const targetFileIndex = targetLogicalIndex * stride;

    const beforeMapping = layer.getDrawSlotMapping();
    expect(beforeMapping.interleaved).toBe(false);
    expect(beforeMapping.toDrawSlot(targetLogicalIndex)).toBe(targetLogicalIndex);
    expect(beforeMapping.toLogicalIndex(targetLogicalIndex)).toBe(targetLogicalIndex);

    layer.setSelection([targetFileIndex], stride);
    const selBefore = Array.from(geometry.getAttribute("pointSelection").array as Float32Array);
    expect(selBefore[targetLogicalIndex]).toBe(1);
    expect(selBefore.filter((v) => v === 1)).toHaveLength(1);

    layer.setPointCount(4);
    const afterMapping = layer.getDrawSlotMapping();
    expect(afterMapping.interleaved).toBe(true);
    const mappedSlot = afterMapping.toDrawSlot(targetLogicalIndex);
    expect(mappedSlot).toBeGreaterThanOrEqual(0);
    expect(mappedSlot).toBeLessThan(pointCount);
    expect(afterMapping.toLogicalIndex(mappedSlot)).toBe(targetLogicalIndex);

    const selAfter = Array.from(geometry.getAttribute("pointSelection").array as Float32Array);
    expect(selAfter[mappedSlot]).toBe(1);
    expect(selAfter.filter((v) => v === 1)).toHaveLength(1);

    const seenSlots = new Set<number>();
    for (let i = 0; i < pointCount; i += 1) {
      const slot = afterMapping.toDrawSlot(i);
      expect(afterMapping.toLogicalIndex(slot)).toBe(i);
      seenSlots.add(slot);
    }
    expect(seenSlots.size).toBe(pointCount);

    layer.setSelection([2 * stride, targetFileIndex], stride);
    const selReselected = Array.from(geometry.getAttribute("pointSelection").array as Float32Array);
    expect(selReselected[afterMapping.toDrawSlot(2)]).toBe(1);
    expect(selReselected[mappedSlot]).toBe(1);
    expect(selReselected.filter((v) => v === 1)).toHaveLength(2);

    layer.setPointCount(pointCount);
    expect(layer.getDrawSlotMapping().toDrawSlot(targetLogicalIndex)).toBe(mappedSlot);
    expect((geometry.getAttribute("pointSelection").array as Float32Array)[mappedSlot]).toBe(1);

    layer.dispose();
    geometry.dispose();
  });

  it("binds both shared vec4 position and color GPUBuffers for GPU-direct octree layers with updateGpuDirectPointCount and color upload support", () => {
    const createdBuffers: Array<{
      label: string;
      destroy: ReturnType<typeof vi.fn>;
      size: number;
    }> = [];
    const writeBuffer = vi.fn();
    const device = {
      limits: {
        maxStorageBufferBindingSize: 134_217_728,
        maxBufferSize: 268_435_456,
      },
      createBuffer: vi.fn((desc: GPUBufferDescriptor) => {
        const buf = {
          label: desc.label ?? "",
          size: desc.size,
          usage: desc.usage,
          destroy: vi.fn(),
        };
        createdBuffers.push(buf);
        return buf as unknown as GPUBuffer;
      }),
      queue: {
        writeBuffer,
      },
    } as unknown as GPUDevice;
    const runtime = new WorkbenchGpuRuntime({
      coordinator: new RasterResourceCoordinator(),
      gpu: null,
    });
    const session: WorkbenchGpuReadySession = {
      generation: 1,
      workbenchId: "direct-layer-wb",
      domain: "3d-multimodal",
      root: {} as WorkbenchGpuReadySession["root"],
      device,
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

    const shared = new SharedPointPositionBuffer(runtime, session);
    const target = shared.prepareDirectGpuWrite(8, { withColorBuffer: true });
    expect(target?.colorBuffer).not.toBeNull();
    const snap = shared.commitDirectGpuWrite({
      sourceKind: "octree",
      sourceKey: "octree:direct:1",
      pointCount: 4,
      hasDirectColors: true,
    });
    expect(snap).not.toBeNull();

    const backendMap = new WeakMap<object, { buffer?: GPUBuffer }>();
    const fakeRenderer = {
      backend: {
        isWebGPUBackend: true,
        device,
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
    } as unknown as PointCloudRenderer;

    const geometry = new THREE.BufferGeometry();
    geometry.setDrawRange(0, 4);
    const layer = createWebGpuPointCloudLayer(geometry, {
      pointSize: 0.06,
      sizeAttenuation: true,
      selection: true,
      clipping: true,
      spreadPointBudget: true,
      pointCapacity: snap!.capacityPoints,
      initialPointCount: 4,
      sharedPositions: { renderer: fakeRenderer, sharedPositions: shared },
    });

    expect(layer.getSharedPositionBuffer()).toBe(snap!.buffer);
    expect(layer.getSharedColorBuffer()).toBe(snap!.colorBuffer);
    expect((layer.object as THREE.Object3D & { isClippingGroup?: boolean }).isClippingGroup).toBe(
      true,
    );
    expect(createdBuffers).toHaveLength(2);

    shared.commitDirectGpuWrite({
      sourceKind: "octree",
      sourceKey: "octree:direct:2",
      pointCount: 8,
      hasDirectColors: true,
    });
    expect(layer.updateGpuDirectPointCount(8)).toBe(true);
    expect(geometry.drawRange.count).toBe(8);

    layer.setPointCount(4);
    expect(layer.getDrawSlotMapping().interleaved).toBe(true);

    const customRgb = new Float32Array(8 * 3).fill(0.5);
    layer.updateColors(customRgb);
    expect(writeBuffer).toHaveBeenCalled();

    layer.dispose();
    expect(createdBuffers[0].destroy).not.toHaveBeenCalled();
    expect(createdBuffers[1].destroy).not.toHaveBeenCalled();
    expect(layer.getSharedPositionBuffer()).toBeNull();
    expect(layer.getSharedColorBuffer()).toBeNull();

    shared.dispose();
    expect(createdBuffers[0].destroy).toHaveBeenCalledTimes(1);
    expect(createdBuffers[1].destroy).toHaveBeenCalledTimes(1);
    expect(runtime.getStatus(true).pointCloudVramBytes).toBe(0);
    geometry.dispose();
  });
});
