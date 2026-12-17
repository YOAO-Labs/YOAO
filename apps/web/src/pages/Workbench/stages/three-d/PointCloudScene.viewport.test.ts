import * as THREE from "three";
import { describe, expect, it, vi } from "vitest";

import { PointCloudScene, resolveFrameDampingFactor } from "./PointCloudScene";

describe("PointCloudScene main interaction coordinates", () => {
  it("uses the main panel for ray picking, rectangle and polygon selection on a shared surface", () => {
    const scene = Object.create(PointCloudScene.prototype) as PointCloudScene;
    const camera = new THREE.PerspectiveCamera(60, 2, 0.1, 100);
    camera.position.set(0, 0, 10);
    camera.updateMatrixWorld();
    const geometry = new THREE.BufferGeometry().setAttribute(
      "position",
      new THREE.BufferAttribute(new Float32Array([0, 0, 0]), 3),
    );
    const raycaster = new THREE.Raycaster();
    const setFromCamera = vi.spyOn(raycaster, "setFromCamera");
    Object.assign(scene, {
      camera,
      container: {
        getBoundingClientRect: () => ({ left: 400, top: 200, width: 400, height: 200 }),
      },
      renderer: {
        domElement: {
          getBoundingClientRect: () => ({ left: 0, top: 0, width: 1600, height: 900 }),
        },
      },
      raycaster,
      boxLayer: new THREE.Group(),
      boxGroups: new Map(),
      pointGeometry: geometry,
      pointRaycastObject: null,
      points: null,
      pointCloudKind: "pcd",
      pointPositionsGeneration: 1,
      pointIndexStride: 1,
      sourcePointCount: 1,
      renderedPointCount: 1,
      groundZ: 0,
    });
    scene.pickBox(600, 300);
    expect(setFromCamera).toHaveBeenLastCalledWith(new THREE.Vector2(0, 0), camera);
    scene.pickPoint(600, 300);
    expect(setFromCamera).toHaveBeenLastCalledWith(new THREE.Vector2(0, 0), camera);
    expect(scene.placeOnGround(600, 300)).toEqual([0, 0, 0]);
    expect(scene.selectPointMaskInScreenRect(590, 290, 610, 310)?.pointIndices).toEqual([0]);
    expect(
      scene.selectPointMaskInScreenPolygon([
        { x: 590, y: 290 },
        { x: 610, y: 290 },
        { x: 610, y: 310 },
        { x: 590, y: 310 },
      ])?.pointIndices,
    ).toEqual([0]);
    geometry.dispose();
  });

  it("renders main viewport in one pass behind opaque floating panels and skips no-op resize invalidations", () => {
    const scene = Object.create(PointCloudScene.prototype) as unknown as {
      resize: () => void;
      resolveMainScissors: (
        mainRect: { left: number; top: number; width: number; height: number },
        canvasRect: { left: number; top: number; width: number; height: number },
      ) => { scissors: Array<{ x: number; y: number; width: number; height: number }> };
    };
    let visibleRegions = [
      { left: 288, top: 28, width: 1000, height: 100 },
      { left: 288, top: 128, width: 700, height: 400 },
      { left: 288, top: 528, width: 1000, height: 500 },
    ];
    let triOccluding: Array<{ left: number; top: number; width: number; height: number }> = [];
    const invalidateAll = vi.fn();
    const setSize = vi.fn();
    Object.assign(scene, {
      container: {
        clientWidth: 1000,
        clientHeight: 1000,
        getBoundingClientRect: () => ({ left: 288, top: 28, width: 1000, height: 1000 }),
      },
      renderSurface: {
        clientWidth: 1600,
        clientHeight: 1052,
      },
      surfaceWidth: 1600,
      surfaceHeight: 1052,
      lastLayoutRenderKey: "",
      rendererStatus: { actualBackend: "webgl2-fallback" },
      renderer: {
        setSize,
        domElement: {
          style: { removeProperty: vi.fn() },
          getBoundingClientRect: () => ({ left: 0, top: 28, width: 1600, height: 1052 }),
        },
      },
      triViewElevated: false,
      triViewLayout: null,
      triViewPass: {
        getOccludingRegions: () => triOccluding,
      },
      getVisibleRegions: () => visibleRegions,
      syncCameraProjectionAspect: vi.fn(),
      invalidateAll,
    });

    const first = scene.resolveMainScissors(
      { left: 288, top: 28, width: 1000, height: 1000 },
      { left: 0, top: 28, width: 1600, height: 1052 },
    );
    expect(first.scissors).toEqual([{ x: 288, y: 0, width: 1000, height: 1000 }]);

    scene.resize();
    expect(invalidateAll).toHaveBeenCalledTimes(1);

    visibleRegions = [
      { left: 288, top: 28, width: 1000, height: 140 },
      { left: 288, top: 168, width: 650, height: 400 },
      { left: 288, top: 568, width: 1000, height: 460 },
    ];
    scene.resize();
    expect(invalidateAll).toHaveBeenCalledTimes(1);

    visibleRegions = [];
    scene.resize();
    expect(invalidateAll).toHaveBeenCalledTimes(2);

    visibleRegions = [
      { left: 288, top: 28, width: 600, height: 1000 },
      { left: 888, top: 428, width: 400, height: 600 },
    ];
    triOccluding = [{ left: 888, top: 28, width: 400, height: 400 }];
    const withFloatingTri = scene.resolveMainScissors(
      { left: 288, top: 28, width: 1000, height: 1000 },
      { left: 0, top: 28, width: 1600, height: 1052 },
    );
    expect(withFloatingTri.scissors).toHaveLength(2);
    scene.resize();
    expect(invalidateAll).toHaveBeenCalledTimes(3);
  });

  it("normalizes camera damping factor by elapsed frame duration so low-FPS viewports settle promptly", () => {
    const base = 0.1;
    expect(resolveFrameDampingFactor(base, 1000 / 60)).toBeCloseTo(base, 6);

    const step30 = resolveFrameDampingFactor(base, 30);
    const step60 = resolveFrameDampingFactor(base, 60);
    expect(Math.pow(1 - step30, 2)).toBeCloseTo(1 - step60, 6);

    expect(resolveFrameDampingFactor(base, 1000 / 120)).toBeLessThan(base);
    expect(resolveFrameDampingFactor(base, 500)).toBeGreaterThan(0.95);
    expect(resolveFrameDampingFactor(base, 2000)).toBeCloseTo(
      resolveFrameDampingFactor(base, 1000),
      6,
    );
    expect(resolveFrameDampingFactor(0, 500)).toBe(0);
    expect(resolveFrameDampingFactor(1, 16)).toBe(1);
  });

  it("caps unselected TriView overview geometry to evenly strided samples and restores full AABB precision when a box is selected", () => {
    const count = 12_000;
    const positions = new Float32Array(count * 3);
    const colors = new Float32Array(count * 3);
    for (let i = 0; i < count; i += 1) {
      positions[i * 3] = i === 100 || i === 101 ? 1 + (i - 100) * 0.2 : 50 + i * 0.01;
      positions[i * 3 + 1] = i === 100 || i === 101 ? 0 : 50;
      positions[i * 3 + 2] = i === 100 || i === 101 ? 1 : 0;
      colors[i * 3] = i / count;
      colors[i * 3 + 1] = 0.5;
      colors[i * 3 + 2] = 1 - i / count;
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
    geometry.setDrawRange(0, count);

    let assignedGeometry: THREE.BufferGeometry | null = null;
    const scene = Object.create(PointCloudScene.prototype) as unknown as {
      syncTriViewGeometry: () => void;
      triViewBox: {
        center: [number, number, number];
        size: [number, number, number];
        rotation: [number, number, number];
      } | null;
      triViewLocalGeometry: THREE.BufferGeometry | null;
    };
    Object.assign(scene, {
      pointGeometry: geometry,
      renderedPointCount: count,
      spatialGrid: null,
      triViewBox: null,
      triViewLocalGeometry: null,
      triViewLocalCapacity: 0,
      triViewVicinityMargin: 1.5,
      triViewPass: {
        setGeometry: (next: THREE.BufferGeometry | null) => {
          assignedGeometry = next;
        },
        getInflightPrewarm: () => null,
      },
    });

    scene.syncTriViewGeometry();
    expect(assignedGeometry).not.toBeNull();
    expect(assignedGeometry).not.toBe(geometry);
    expect(assignedGeometry!.drawRange.count).toBe(4_096);
    const overviewPositions = assignedGeometry!.getAttribute("position").array as Float32Array;
    const overviewColors = assignedGeometry!.getAttribute("color").array as Float32Array;
    expect(overviewPositions[0]).toBeCloseTo(positions[0], 5);
    expect(overviewPositions[4_095 * 3]).toBeGreaterThan(150);
    expect(overviewColors[4_095 * 3]).toBeGreaterThan(0.99);

    const reusedGeometry = assignedGeometry;
    scene.triViewBox = { center: [1, 0, 1], size: [2, 2, 2], rotation: [0, 0, 0] };
    scene.syncTriViewGeometry();
    expect(assignedGeometry).toBe(reusedGeometry);
    expect(assignedGeometry!.drawRange.count).toBe(2);

    scene.triViewBox = null;
    scene.syncTriViewGeometry();
    expect(assignedGeometry).toBe(reusedGeometry);
    expect(assignedGeometry!.drawRange.count).toBe(4_096);

    scene.triViewLocalGeometry?.dispose();
    geometry.dispose();
  });
});
