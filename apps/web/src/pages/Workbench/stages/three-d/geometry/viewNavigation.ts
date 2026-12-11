import * as THREE from "three";

import type { Psr } from "./triview";

export type StandardAxisView = "+x" | "-x" | "+y" | "-y" | "+z" | "-z";

export interface AxisViewSpec {
  id: StandardAxisView;
  label: string;
  direction: readonly [number, number, number];
  up: readonly [number, number, number];
  tip: readonly [number, number, number];
  ortho: boolean;
}

const AXIS_TIP_DISTANCE = 1.48;
const NEGATIVE_TIP_DISTANCE = 1.05;

export const STANDARD_AXIS_VIEWS: readonly AxisViewSpec[] = [
  {
    id: "+x",
    label: "+X",
    direction: [1, 0, 0],
    up: [0, 0, 1],
    tip: [AXIS_TIP_DISTANCE, 0, 0],
    ortho: false,
  },
  {
    id: "-x",
    label: "-X",
    direction: [-1, 0, 0],
    up: [0, 0, 1],
    tip: [-NEGATIVE_TIP_DISTANCE, 0, 0],
    ortho: false,
  },
  {
    id: "+y",
    label: "+Y",
    direction: [0, 1, 0],
    up: [0, 0, 1],
    tip: [0, AXIS_TIP_DISTANCE, 0],
    ortho: false,
  },
  {
    id: "-y",
    label: "-Y",
    direction: [0, -1, 0],
    up: [0, 0, 1],
    tip: [0, -NEGATIVE_TIP_DISTANCE, 0],
    ortho: false,
  },
  {
    id: "+z",
    label: "+Z",
    direction: [0, 0, 1],
    up: [0, 1, 0],
    tip: [0, 0, AXIS_TIP_DISTANCE],
    ortho: true,
  },
  {
    id: "-z",
    label: "-Z",
    direction: [0, 0, -1],
    up: [0, 1, 0],
    tip: [0, 0, -NEGATIVE_TIP_DISTANCE],
    ortho: true,
  },
];

export function getAxisViewSpec(view: StandardAxisView): AxisViewSpec {
  return STANDARD_AXIS_VIEWS.find((item) => item.id === view) ?? STANDARD_AXIS_VIEWS[4];
}

export function computeOrthoFrustum(
  halfHeight: number,
  aspect: number,
): { left: number; right: number; top: number; bottom: number } {
  const safeHalf = Math.max(0.5, Number.isFinite(halfHeight) ? halfHeight : 10);
  const safeAspect = Number.isFinite(aspect) && aspect > 0 ? aspect : 1;
  const halfWidth = safeHalf * safeAspect;
  return {
    left: -halfWidth,
    right: halfWidth,
    top: safeHalf,
    bottom: -safeHalf,
  };
}

export function orthoHalfHeightFromPerspective(distance: number, fovDeg: number): number {
  const safeDist = Math.max(0.5, Number.isFinite(distance) ? distance : 10);
  const safeFov = Math.min(170, Math.max(5, Number.isFinite(fovDeg) ? fovDeg : 60));
  return Math.max(0.5, safeDist * Math.tan((safeFov * Math.PI) / 360));
}

export function perspectiveDistanceFromOrtho(
  halfHeight: number,
  zoom: number,
  fovDeg: number,
): number {
  const safeFov = Math.min(170, Math.max(5, Number.isFinite(fovDeg) ? fovDeg : 60));
  const safeZoom = Math.max(0.05, Number.isFinite(zoom) ? zoom : 1);
  const effectiveHalf = Math.max(0.25, halfHeight / safeZoom);
  return Math.max(0.5, effectiveHalf / Math.tan((safeFov * Math.PI) / 360));
}

export function computeOrthoPointSizePixels(
  pointSizeMeters: number,
  orthoSpanY: number,
  viewportHeightPx: number,
  perspectiveFovDeg = 60,
  pixelRatio = 1,
): number {
  const safeSpan = Math.max(0.5, orthoSpanY);
  const safeFov = Math.min(
    170,
    Math.max(5, Number.isFinite(perspectiveFovDeg) ? perspectiveFovDeg : 60),
  );
  const safeDpr = Math.max(1, Number.isFinite(pixelRatio) ? pixelRatio : 1);
  const raw =
    (pointSizeMeters * Math.max(1, viewportHeightPx) * Math.tan((safeFov * Math.PI) / 360)) /
    safeSpan;
  const minCssPx = 1 / safeDpr;
  return THREE.MathUtils.clamp(raw, minCssPx, 10);
}

export interface AxisGizmoRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export function computeAxisGizmoRect(mainRect: AxisGizmoRect): AxisGizmoRect {
  const size = Math.min(
    76,
    Math.max(58, Math.floor(Math.min(mainRect.width, mainRect.height) * 0.1)),
  );
  const margin = 6;
  const bottomMargin = 6;
  return {
    left: mainRect.left + margin,
    top: mainRect.top + mainRect.height - bottomMargin - size,
    width: size,
    height: size,
  };
}

export function pickAxisGizmoView(
  clientX: number,
  clientY: number,
  gizmoRect: AxisGizmoRect,
  axisCamera: THREE.PerspectiveCamera,
  hitRadiusPx = 15,
): StandardAxisView | null {
  if (
    clientX < gizmoRect.left ||
    clientX > gizmoRect.left + gizmoRect.width ||
    clientY < gizmoRect.top ||
    clientY > gizmoRect.top + gizmoRect.height
  ) {
    return null;
  }
  axisCamera.updateMatrixWorld(true);
  const projected = new THREE.Vector3();
  let bestView: StandardAxisView | null = null;
  let bestDepth = Infinity;
  let bestDistSq = Infinity;
  const radiusSq = hitRadiusPx * hitRadiusPx;
  for (const spec of STANDARD_AXIS_VIEWS) {
    projected.set(spec.tip[0], spec.tip[1], spec.tip[2]).project(axisCamera);
    const sx = gizmoRect.left + (projected.x + 1) * 0.5 * gizmoRect.width;
    const sy = gizmoRect.top + (1 - projected.y) * 0.5 * gizmoRect.height;
    const dx = clientX - sx;
    const dy = clientY - sy;
    const distSq = dx * dx + dy * dy;
    if (distSq > radiusSq) continue;
    if (
      projected.z < bestDepth - 1e-3 ||
      (Math.abs(projected.z - bestDepth) <= 1e-3 && distSq < bestDistSq)
    ) {
      bestDepth = projected.z;
      bestDistSq = distSq;
      bestView = spec.id;
    }
  }
  return bestView;
}

export interface FlyKeyState {
  forward: boolean;
  backward: boolean;
  left: boolean;
  right: boolean;
  up: boolean;
  down: boolean;
  boost: boolean;
}

export function computeFlyDisplacement(
  keys: FlyKeyState,
  forwardDir: readonly [number, number, number],
  rightDir: readonly [number, number, number],
  upDir: readonly [number, number, number],
  dtSeconds: number,
  baseSpeedMetersPerSec: number,
): [number, number, number] {
  const f = (keys.forward ? 1 : 0) - (keys.backward ? 1 : 0);
  const r = (keys.right ? 1 : 0) - (keys.left ? 1 : 0);
  const u = (keys.up ? 1 : 0) - (keys.down ? 1 : 0);
  if (f === 0 && r === 0 && u === 0) return [0, 0, 0];
  let dx = forwardDir[0] * f + rightDir[0] * r + upDir[0] * u;
  let dy = forwardDir[1] * f + rightDir[1] * r + upDir[1] * u;
  let dz = forwardDir[2] * f + rightDir[2] * r + upDir[2] * u;
  const len = Math.hypot(dx, dy, dz);
  if (len < 1e-6) return [0, 0, 0];
  const speed = baseSpeedMetersPerSec * (keys.boost ? 2.5 : 1) * Math.max(0, dtSeconds);
  const scale = speed / len;
  dx *= scale;
  dy *= scale;
  dz *= scale;
  return [dx, dy, dz];
}

export function computeBoxNudge(psr: Psr, key: string, shiftKey: boolean): Psr | null {
  const linearStep = shiftKey ? 0.25 : 0.05;
  const yawStep = ((shiftKey ? 5 : 1) * Math.PI) / 180;
  const yaw = psr.rotation[2];
  const cos = Math.cos(yaw);
  const sin = Math.sin(yaw);
  const center: [number, number, number] = [psr.center[0], psr.center[1], psr.center[2]];
  const rotation: [number, number, number] = [psr.rotation[0], psr.rotation[1], psr.rotation[2]];

  switch (key) {
    case "ArrowUp":
      center[0] += cos * linearStep;
      center[1] += sin * linearStep;
      return { center, size: [...psr.size], rotation };
    case "ArrowDown":
      center[0] -= cos * linearStep;
      center[1] -= sin * linearStep;
      return { center, size: [...psr.size], rotation };
    case "ArrowLeft":
      center[0] -= sin * linearStep;
      center[1] += cos * linearStep;
      return { center, size: [...psr.size], rotation };
    case "ArrowRight":
      center[0] += sin * linearStep;
      center[1] -= cos * linearStep;
      return { center, size: [...psr.size], rotation };
    case "PageUp":
      center[2] += linearStep;
      return { center, size: [...psr.size], rotation };
    case "PageDown":
      center[2] -= linearStep;
      return { center, size: [...psr.size], rotation };
    case ",":
      rotation[2] += yawStep;
      return { center, size: [...psr.size], rotation };
    case ".":
      rotation[2] -= yawStep;
      return { center, size: [...psr.size], rotation };
    default:
      return null;
  }
}

export function resolveNumpadStandardView(
  code: string,
  ctrlOrMeta: boolean,
): StandardAxisView | null {
  if (code === "Numpad1") return ctrlOrMeta ? "-x" : "+x";
  if (code === "Numpad3") return ctrlOrMeta ? "-y" : "+y";
  if (code === "Numpad7") return ctrlOrMeta ? "-z" : "+z";
  return null;
}

const FRUSTUM_TEST_POINT = new THREE.Vector3();
const FRUSTUM_BOX_QUAT = new THREE.Quaternion();
const FRUSTUM_BOX_EULER = new THREE.Euler();

export function isBoxInCameraFrustum(
  center: readonly [number, number, number],
  size: readonly [number, number, number],
  rotation: readonly [number, number, number],
  frustum: THREE.Frustum,
): boolean {
  FRUSTUM_TEST_POINT.set(center[0], center[1], center[2]);
  if (frustum.containsPoint(FRUSTUM_TEST_POINT)) return true;
  FRUSTUM_BOX_EULER.set(rotation[0], rotation[1], rotation[2], "XYZ");
  FRUSTUM_BOX_QUAT.setFromEuler(FRUSTUM_BOX_EULER);
  const hx = Math.abs(size[0]) * 0.5;
  const hy = Math.abs(size[1]) * 0.5;
  const hz = Math.abs(size[2]) * 0.5;
  for (const sx of [-1, 1]) {
    for (const sy of [-1, 1]) {
      for (const sz of [-1, 1]) {
        FRUSTUM_TEST_POINT.set(sx * hx, sy * hy, sz * hz)
          .applyQuaternion(FRUSTUM_BOX_QUAT)
          .add(new THREE.Vector3(center[0], center[1], center[2]));
        if (frustum.containsPoint(FRUSTUM_TEST_POINT)) return true;
      }
    }
  }
  return false;
}
