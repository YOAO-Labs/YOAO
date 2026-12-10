import * as THREE from "three";

type Vec3 = readonly [number, number, number];

export function boxToMatrix4(center: Vec3, size: Vec3, rotation: Vec3): THREE.Matrix4 {
  const position = new THREE.Vector3(center[0], center[1], center[2]);
  const euler = new THREE.Euler(rotation[0], rotation[1], rotation[2], "XYZ");
  const quaternion = new THREE.Quaternion().setFromEuler(euler);
  const scale = new THREE.Vector3(size[0], size[1], size[2]);
  return new THREE.Matrix4().compose(position, quaternion, scale);
}

const UNIT_CUBE_CORNERS: ReadonlyArray<Vec3> = [
  [-0.5, -0.5, -0.5],
  [0.5, -0.5, -0.5],
  [0.5, 0.5, -0.5],
  [-0.5, 0.5, -0.5],
  [-0.5, -0.5, 0.5],
  [0.5, -0.5, 0.5],
  [0.5, 0.5, 0.5],
  [-0.5, 0.5, 0.5],
];

export const BOX_FRONT_FACE_INDICES = [1, 2, 6, 5] as const;

export const BOX_FRONT_FACE_EDGES: ReadonlyArray<readonly [number, number]> = [
  [1, 2],
  [2, 6],
  [6, 5],
  [5, 1],
];

export const BOX_FRONT_FACE_DIAGONALS: ReadonlyArray<readonly [number, number]> = [
  [1, 6],
  [2, 5],
];

function cleanZero(value: number): number {
  return Math.abs(value) < 1e-9 ? 0 : value;
}

export function flipBoxHeading(rotation: Vec3): [number, number, number] {
  const qOld = new THREE.Quaternion().setFromEuler(
    new THREE.Euler(rotation[0], rotation[1], rotation[2], "XYZ"),
  );
  const qFlip = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), Math.PI);
  const euler = new THREE.Euler().setFromQuaternion(qOld.multiply(qFlip), "XYZ");
  return [cleanZero(euler.x), cleanZero(euler.y), cleanZero(euler.z)];
}

export function createUnitHeadingGeometry(): THREE.BufferGeometry {
  const positions = new Float32Array([
    0.5, -0.5, -0.5, 0.5, 0.5, 0.5, 0.5, 0.5, -0.5, 0.5, -0.5, 0.5, 0.5, 0, 0, 0.74, 0, 0, 0.64,
    0.12, 0, 0.74, 0, 0, 0.64, -0.12, 0, 0.74, 0, 0,
  ]);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  return geometry;
}

export function psrToCorners(center: Vec3, size: Vec3, rotation: Vec3): THREE.Vector3[] {
  const m = boxToMatrix4(center, size, rotation);
  return UNIT_CUBE_CORNERS.map((c) => new THREE.Vector3(c[0], c[1], c[2]).applyMatrix4(m));
}

function unitAxis(axis: 0 | 1 | 2): THREE.Vector3 {
  return new THREE.Vector3(axis === 0 ? 1 : 0, axis === 1 ? 1 : 0, axis === 2 ? 1 : 0);
}

export function boxAxisWorldDir(rotation: Vec3, axis: 0 | 1 | 2): THREE.Vector3 {
  const q = new THREE.Quaternion().setFromEuler(
    new THREE.Euler(rotation[0], rotation[1], rotation[2], "XYZ"),
  );
  return unitAxis(axis).applyQuaternion(q).normalize();
}

export function worldToBox(center: Vec3, size: Vec3, rotation: Vec3): THREE.Matrix4 {
  return boxToMatrix4(center, size, rotation).invert();
}

export function boxLocalClipPlanes(
  center: Vec3,
  size: Vec3,
  rotation: Vec3,
  margin = 0,
): THREE.Plane[] {
  const c = new THREE.Vector3(center[0], center[1], center[2]);
  const planes: THREE.Plane[] = [];
  for (let axis = 0; axis < 3; axis++) {
    const dir = boxAxisWorldDir(rotation, axis as 0 | 1 | 2);
    const half = size[axis] / 2 + margin;
    planes.push(
      new THREE.Plane().setFromNormalAndCoplanarPoint(
        dir.clone().negate(),
        c.clone().addScaledVector(dir, half),
      ),
    );
    planes.push(
      new THREE.Plane().setFromNormalAndCoplanarPoint(
        dir.clone(),
        c.clone().addScaledVector(dir, -half),
      ),
    );
  }
  return planes;
}
