import * as THREE from "three";
import { PointsNodeMaterial } from "three/webgpu";
import { expect, it } from "vitest";

import { createWebGpuPointCloudLayer } from "./webgpuPointCloudLayer";

it("draws points from every quadrant at reduced budget and keeps raw selection attached", () => {
  const positions = Float32Array.from({ length: 48 }, (_, i) => (i % 3 === 0 ? i / 3 : 0));
  const colors = Float32Array.from(positions, (x) => x / 16);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  geometry.setDrawRange(0, 16);
  const layer = createWebGpuPointCloudLayer(geometry, {
    pointSize: 2,
    sizeAttenuation: false,
    selection: true,
    spreadPointBudget: true,
  });

  try {
    const sprite = layer.object;
    if (!(sprite instanceof THREE.Sprite && sprite.material instanceof PointsNodeMaterial)) {
      throw new Error("Expected the point layer to draw instanced sprites");
    }
    const draw = sprite.material.positionNode;
    if (!draw || !("attribute" in draw) || !(draw.attribute instanceof THREE.BufferAttribute)) {
      throw new Error("Expected sprite positions to be driven by an instance attribute");
    }
    const drawPositions = draw.attribute;
    layer.setPointCount(4);
    const rendered = Array.from({ length: sprite.count }, (_, index) => drawPositions.getX(index));
    expect(rendered.map((x) => Math.floor(x / 4)).sort()).toEqual([0, 1, 2, 3]);
    expect(geometry.drawRange.count).toBe(16);

    const rawIndex = rendered[0] * 3;
    const offscreenIndex = Array.from({ length: 16 }, (_, index) => index).find(
      (i) => !rendered.includes(i),
    )!;
    layer.setSelection([rawIndex, offscreenIndex * 3], 3);
    const selected = geometry.getAttribute("pointSelection");
    expect(selected.getX(0)).toBe(1);
    layer.setPointCount(16);
    const highlighted = Array.from({ length: sprite.count }, (_, index) =>
      selected.getX(index) ? drawPositions.getX(index) : null,
    ).filter((i) => i !== null);
    expect(highlighted).toEqual([rendered[0], offscreenIndex]);
    expect(Array.from({ length: 16 }, (_, i) => geometry.getAttribute("position").getX(i))).toEqual(
      Array.from({ length: 16 }, (_, i) => i),
    );
  } finally {
    layer.dispose();
    geometry.dispose();
  }
});
