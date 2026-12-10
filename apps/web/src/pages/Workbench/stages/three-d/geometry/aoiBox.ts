import * as THREE from "three";

export interface AoiBoxState {
  active: boolean;
  center: [number, number, number];
  size: [number, number, number];
  hideSurroundings: boolean;
  keepOutline: boolean;
}

export const DEFAULT_AOI_SIZE: [number, number, number] = [18, 18, 6];

export function createInitialAoiBox(
  center: readonly [number, number, number],
  size: readonly [number, number, number] = DEFAULT_AOI_SIZE,
): AoiBoxState {
  return {
    active: true,
    center: [center[0], center[1], center[2]],
    size: [Math.max(1, size[0]), Math.max(1, size[1]), Math.max(1, size[2])],
    hideSurroundings: true,
    keepOutline: true,
  };
}

export function createAoiBoxAroundSelection(
  box: { center: readonly [number, number, number]; size: readonly [number, number, number] },
  paddingM = 4,
): AoiBoxState {
  return createInitialAoiBox(box.center, [
    Math.max(4, box.size[0] + paddingM * 2),
    Math.max(4, box.size[1] + paddingM * 2),
    Math.max(3, box.size[2] + paddingM),
  ]);
}

export function aoiBoxClipPlanes(aoi: AoiBoxState): THREE.Plane[] {
  if (!aoi.active || !aoi.hideSurroundings) return [];
  const hx = Math.max(0.5, aoi.size[0] * 0.5);
  const hy = Math.max(0.5, aoi.size[1] * 0.5);
  const hz = Math.max(0.5, aoi.size[2] * 0.5);
  const [cx, cy, cz] = aoi.center;
  return [
    new THREE.Plane(new THREE.Vector3(1, 0, 0), -(cx - hx)),
    new THREE.Plane(new THREE.Vector3(-1, 0, 0), cx + hx),
    new THREE.Plane(new THREE.Vector3(0, 1, 0), -(cy - hy)),
    new THREE.Plane(new THREE.Vector3(0, -1, 0), cy + hy),
    new THREE.Plane(new THREE.Vector3(0, 0, 1), -(cz - hz)),
    new THREE.Plane(new THREE.Vector3(0, 0, -1), cz + hz),
  ];
}

export function isPointInsideAoi(
  x: number,
  y: number,
  z: number,
  aoi: AoiBoxState | null,
): boolean {
  if (!aoi || !aoi.active || !aoi.hideSurroundings) return true;
  const hx = Math.max(0.5, aoi.size[0] * 0.5);
  const hy = Math.max(0.5, aoi.size[1] * 0.5);
  const hz = Math.max(0.5, aoi.size[2] * 0.5);
  return (
    Math.abs(x - aoi.center[0]) <= hx &&
    Math.abs(y - aoi.center[1]) <= hy &&
    Math.abs(z - aoi.center[2]) <= hz
  );
}
