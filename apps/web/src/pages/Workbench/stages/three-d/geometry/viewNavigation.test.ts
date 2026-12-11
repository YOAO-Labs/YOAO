import { describe, expect, it } from "vitest";
import * as THREE from "three";

import {
  computeAxisGizmoRect,
  computeBoxNudge,
  computeFlyDisplacement,
  computeOrthoFrustum,
  computeOrthoPointSizePixels,
  isBoxInCameraFrustum,
  orthoHalfHeightFromPerspective,
  perspectiveDistanceFromOrtho,
  pickAxisGizmoView,
  resolveNumpadStandardView,
} from "./viewNavigation";

describe("viewNavigation", () => {
  it("converts between perspective distance and ortho frustum half-height consistently", () => {
    const halfHeight = orthoHalfHeightFromPerspective(20, 60);
    const backDistance = perspectiveDistanceFromOrtho(halfHeight, 1, 60);
    expect(backDistance).toBeCloseTo(20, 5);

    const zoomedDistance = perspectiveDistanceFromOrtho(halfHeight, 2, 60);
    expect(zoomedDistance).toBeCloseTo(10, 5);

    const frustum = computeOrthoFrustum(halfHeight, 16 / 9);
    expect(frustum.top).toBeCloseTo(halfHeight, 5);
    expect(frustum.right).toBeCloseTo(halfHeight * (16 / 9), 5);
  });

  it("matches perspective point pixel size in ortho BEV and clamps to physical pixel floor", () => {
    const dist = 20;
    const fov = 60;
    const orthoSpanY = orthoHalfHeightFromPerspective(dist, fov) * 2;
    const perspectiveCssPx = (0.1 * (1000 * 0.5)) / dist;
    const orthoCssPx = computeOrthoPointSizePixels(0.1, orthoSpanY, 1000, fov, 1);
    expect(orthoCssPx).toBeCloseTo(perspectiveCssPx, 5);

    expect(computeOrthoPointSizePixels(0.01, 200, 500, 60, 1)).toBeCloseTo(1, 5);
    expect(computeOrthoPointSizePixels(0.01, 200, 500, 60, 2)).toBeCloseTo(0.5, 5);
    expect(computeOrthoPointSizePixels(0.5, 2, 1000, 60, 2)).toBe(10);
  });

  it("places a compact axis gizmo flush at bottom-left and picks the frontmost tip when clicked", () => {
    const axisCamera = new THREE.PerspectiveCamera(35, 1, 0.1, 20);
    axisCamera.position.set(0, -6.2, 0);
    axisCamera.up.set(0, 0, 1);
    axisCamera.lookAt(0, 0, 0);
    axisCamera.updateProjectionMatrix();
    axisCamera.updateMatrixWorld(true);

    const rect = computeAxisGizmoRect({ left: 0, top: 0, width: 1000, height: 800 });
    expect(rect.width).toBeLessThanOrEqual(76);
    expect(rect.width).toBeGreaterThanOrEqual(58);
    expect(rect.left).toBe(6);
    expect(800 - (rect.top + rect.height)).toBe(6);

    const projectedZ = new THREE.Vector3(0, 0, 1.48).project(axisCamera);
    const sx = rect.left + (projectedZ.x + 1) * 0.5 * rect.width;
    const sy = rect.top + (1 - projectedZ.y) * 0.5 * rect.height;

    expect(pickAxisGizmoView(sx, sy, rect, axisCamera)).toBe("+z");
    expect(pickAxisGizmoView(rect.left - 20, sy, rect, axisCamera)).toBeNull();
  });

  it("computes normalized WASD+QE fly displacement with shift boost", () => {
    const base = computeFlyDisplacement(
      {
        forward: true,
        backward: false,
        left: false,
        right: true,
        up: false,
        down: false,
        boost: false,
      },
      [1, 0, 0],
      [0, -1, 0],
      [0, 0, 1],
      1,
      10,
    );
    expect(Math.hypot(base[0], base[1], base[2])).toBeCloseTo(10, 4);
    expect(base[0]).toBeGreaterThan(0);
    expect(base[1]).toBeLessThan(0);

    const boosted = computeFlyDisplacement(
      {
        forward: false,
        backward: false,
        left: false,
        right: false,
        up: true,
        down: false,
        boost: true,
      },
      [1, 0, 0],
      [0, -1, 0],
      [0, 0, 1],
      0.5,
      10,
    );
    expect(boosted).toEqual([0, 0, 12.5]);
  });

  it("nudges 3D box along local heading, lateral axis, Z, and yaw", () => {
    const box = {
      center: [10, 20, 1] as [number, number, number],
      size: [4, 2, 1.5] as [number, number, number],
      rotation: [0, 0, Math.PI / 2] as [number, number, number],
    };
    const forward = computeBoxNudge(box, "ArrowUp", false)!;
    expect(forward.center[0]).toBeCloseTo(10, 5);
    expect(forward.center[1]).toBeCloseTo(20.05, 5);

    const coarseUp = computeBoxNudge(box, "PageUp", true)!;
    expect(coarseUp.center[2]).toBeCloseTo(1.25, 5);

    const yawed = computeBoxNudge(box, ".", true)!;
    expect(yawed.rotation[2]).toBeCloseTo(Math.PI / 2 - (5 * Math.PI) / 180, 5);
  });

  it("resolves numpad standard views and checks frustum visibility", () => {
    expect(resolveNumpadStandardView("Numpad1", false)).toBe("+x");
    expect(resolveNumpadStandardView("Numpad1", true)).toBe("-x");
    expect(resolveNumpadStandardView("Numpad7", false)).toBe("+z");
    expect(resolveNumpadStandardView("KeyA", false)).toBeNull();

    const cam = new THREE.PerspectiveCamera(60, 1, 0.1, 100);
    cam.position.set(0, -20, 0);
    cam.up.set(0, 0, 1);
    cam.lookAt(0, 0, 0);
    cam.updateMatrixWorld(true);
    cam.updateProjectionMatrix();
    const frustum = new THREE.Frustum().setFromProjectionMatrix(
      new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse),
    );
    expect(isBoxInCameraFrustum([0, 0, 0], [4, 2, 1.5], [0, 0, 0], frustum)).toBe(true);
    expect(isBoxInCameraFrustum([0, -50, 0], [4, 2, 1.5], [0, 0, 0], frustum)).toBe(false);
  });
});
