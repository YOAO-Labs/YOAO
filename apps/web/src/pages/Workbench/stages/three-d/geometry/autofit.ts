import * as THREE from "three";

import type { Psr } from "./triview";
import { MIN_SIZE } from "./triview";

type Vec3 = readonly [number, number, number];

const FIT_YAW_MIN_POINTS = 20;

interface BoxTransform {
  cx: number;
  cy: number;
  cz: number;
  hx: number;
  hy: number;
  hz: number;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
  r00: number;
  r01: number;
  r02: number;
  r10: number;
  r11: number;
  r12: number;
  r20: number;
  r21: number;
  r22: number;
  q: THREE.Quaternion;
}

function buildBoxTransform(psr: Psr): BoxTransform {
  const q = new THREE.Quaternion().setFromEuler(
    new THREE.Euler(psr.rotation[0], psr.rotation[1], psr.rotation[2], "XYZ"),
  );
  const qInv = q.clone().invert();
  const mat = new THREE.Matrix4().makeRotationFromQuaternion(qInv);
  const e = mat.elements;
  const r00 = e[0],
    r01 = e[4],
    r02 = e[8];
  const r10 = e[1],
    r11 = e[5],
    r12 = e[9];
  const r20 = e[2],
    r21 = e[6],
    r22 = e[10];

  const hx = psr.size[0] / 2;
  const hy = psr.size[1] / 2;
  const hz = psr.size[2] / 2;
  const ax = Math.abs(r00) * hx + Math.abs(r10) * hy + Math.abs(r20) * hz + 1e-6;
  const ay = Math.abs(r01) * hx + Math.abs(r11) * hy + Math.abs(r21) * hz + 1e-6;
  const az = Math.abs(r02) * hx + Math.abs(r12) * hy + Math.abs(r22) * hz + 1e-6;
  const cx = psr.center[0];
  const cy = psr.center[1];
  const cz = psr.center[2];

  return {
    cx,
    cy,
    cz,
    hx,
    hy,
    hz,
    minX: cx - ax,
    maxX: cx + ax,
    minY: cy - ay,
    maxY: cy + ay,
    minZ: cz - az,
    maxZ: cz + az,
    r00,
    r01,
    r02,
    r10,
    r11,
    r12,
    r20,
    r21,
    r22,
    q,
  };
}

function clampSize(s: Vec3): Vec3 {
  return [Math.max(MIN_SIZE, s[0]), Math.max(MIN_SIZE, s[1]), Math.max(MIN_SIZE, s[2])];
}

export function fitSize(positions: Float32Array, psr: Psr, padding: number = 0.05): Psr {
  const t = buildBoxTransform(psr);
  const {
    cx,
    cy,
    cz,
    hx,
    hy,
    hz,
    minX: bMinX,
    maxX: bMaxX,
    minY: bMinY,
    maxY: bMaxY,
    minZ: bMinZ,
    maxZ: bMaxZ,
    r00,
    r01,
    r02,
    r10,
    r11,
    r12,
    r20,
    r21,
    r22,
  } = t;
  const n = Math.floor(positions.length / 3);
  let count = 0;
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;

  for (let i = 0; i < n; i += 1) {
    const i3 = i * 3;
    const px = positions[i3];
    if (px < bMinX || px > bMaxX) continue;
    const py = positions[i3 + 1];
    if (py < bMinY || py > bMaxY) continue;
    const pz = positions[i3 + 2];
    if (pz < bMinZ || pz > bMaxZ) continue;
    const dx = px - cx;
    const dy = py - cy;
    const dz = pz - cz;
    const lx = r00 * dx + r01 * dy + r02 * dz;
    if (lx < -hx || lx > hx) continue;
    const ly = r10 * dx + r11 * dy + r12 * dz;
    if (ly < -hy || ly > hy) continue;
    const lz = r20 * dx + r21 * dy + r22 * dz;
    if (lz < -hz || lz > hz) continue;
    count += 1;
    if (lx < minX) minX = lx;
    if (lx > maxX) maxX = lx;
    if (ly < minY) minY = ly;
    if (ly > maxY) maxY = ly;
    if (lz < minZ) minZ = lz;
    if (lz > maxZ) maxZ = lz;
  }

  if (count < 3) {
    return { center: psr.center, size: psr.size, rotation: psr.rotation };
  }
  const cxLocal = (minX + maxX) / 2;
  const cyLocal = (minY + maxY) / 2;
  const czLocal = (minZ + maxZ) / 2;
  const offset = new THREE.Vector3(cxLocal, cyLocal, czLocal).applyQuaternion(t.q);
  const newCenter: Vec3 = [cx + offset.x, cy + offset.y, cz + offset.z];
  const newSize = clampSize([
    maxX - minX + 2 * padding,
    maxY - minY + 2 * padding,
    maxZ - minZ + 2 * padding,
  ]);
  return { center: newCenter, size: newSize, rotation: psr.rotation };
}

export function fitBottom(positions: Float32Array, psr: Psr): Psr {
  const {
    cx,
    cy,
    cz,
    hx,
    hy,
    hz,
    minX: bMinX,
    maxX: bMaxX,
    minY: bMinY,
    maxY: bMaxY,
    minZ: bMinZ,
    maxZ: bMaxZ,
    r00,
    r01,
    r02,
    r10,
    r11,
    r12,
    r20,
    r21,
    r22,
  } = buildBoxTransform(psr);
  const n = Math.floor(positions.length / 3);
  let count = 0;
  let zMin = Infinity;

  for (let i = 0; i < n; i += 1) {
    const i3 = i * 3;
    const px = positions[i3];
    if (px < bMinX || px > bMaxX) continue;
    const py = positions[i3 + 1];
    if (py < bMinY || py > bMaxY) continue;
    const pz = positions[i3 + 2];
    if (pz < bMinZ || pz > bMaxZ) continue;
    const dx = px - cx;
    const dy = py - cy;
    const dz = pz - cz;
    const lx = r00 * dx + r01 * dy + r02 * dz;
    if (lx < -hx || lx > hx) continue;
    const ly = r10 * dx + r11 * dy + r12 * dz;
    if (ly < -hy || ly > hy) continue;
    const lz = r20 * dx + r21 * dy + r22 * dz;
    if (lz < -hz || lz > hz) continue;
    count += 1;
    if (pz < zMin) zMin = pz;
  }

  if (count === 0) {
    return { center: psr.center, size: psr.size, rotation: psr.rotation };
  }
  const newCz = zMin + psr.size[2] / 2;
  return {
    center: [psr.center[0], psr.center[1], newCz],
    size: psr.size,
    rotation: psr.rotation,
  };
}

export function fitYaw(positions: Float32Array, psr: Psr): Psr {
  const {
    cx,
    cy,
    cz,
    hx,
    hy,
    hz,
    minX: bMinX,
    maxX: bMaxX,
    minY: bMinY,
    maxY: bMaxY,
    minZ: bMinZ,
    maxZ: bMaxZ,
    r00,
    r01,
    r02,
    r10,
    r11,
    r12,
    r20,
    r21,
    r22,
  } = buildBoxTransform(psr);
  const n = Math.floor(positions.length / 3);
  let count = 0;
  let sumX = 0;
  let sumY = 0;
  let sumXX = 0;
  let sumXY = 0;
  let sumYY = 0;

  for (let i = 0; i < n; i += 1) {
    const i3 = i * 3;
    const px = positions[i3];
    if (px < bMinX || px > bMaxX) continue;
    const py = positions[i3 + 1];
    if (py < bMinY || py > bMaxY) continue;
    const pz = positions[i3 + 2];
    if (pz < bMinZ || pz > bMaxZ) continue;
    const dx = px - cx;
    const dy = py - cy;
    const dz = pz - cz;
    const lx = r00 * dx + r01 * dy + r02 * dz;
    if (lx < -hx || lx > hx) continue;
    const ly = r10 * dx + r11 * dy + r12 * dz;
    if (ly < -hy || ly > hy) continue;
    const lz = r20 * dx + r21 * dy + r22 * dz;
    if (lz < -hz || lz > hz) continue;
    count += 1;
    sumX += dx;
    sumY += dy;
    sumXX += dx * dx;
    sumXY += dx * dy;
    sumYY += dy * dy;
  }

  if (count < FIT_YAW_MIN_POINTS) {
    return { center: psr.center, size: psr.size, rotation: psr.rotation };
  }
  const meanX = sumX / count;
  const meanY = sumY / count;
  const a = sumXX - count * meanX * meanX;
  const b = sumXY - count * meanX * meanY;
  const d = sumYY - count * meanY * meanY;

  const tr = a + d;
  const det = a * d - b * b;
  const disc = Math.max(0, (tr / 2) * (tr / 2) - det);
  const lambda1 = tr / 2 + Math.sqrt(disc);
  let vx: number;
  let vy: number;
  if (Math.abs(b) > 1e-12) {
    vx = b;
    vy = lambda1 - a;
  } else {
    if (a >= d) {
      vx = 1;
      vy = 0;
    } else {
      vx = 0;
      vy = 1;
    }
  }
  const newYaw = Math.atan2(vy, vx);
  return {
    center: psr.center,
    size: psr.size,
    rotation: [psr.rotation[0], psr.rotation[1], newYaw],
  };
}

export function psrFromPoints(points: Float32Array, padding: number = 0.05): Psr {
  let minX = points[0];
  let maxX = minX;
  let minY = points[1];
  let maxY = minY;
  let minZ = points[2];
  let maxZ = minZ;
  const n = Math.floor(points.length / 3);
  for (let i = 1; i < n; i++) {
    const x = points[i * 3];
    const y = points[i * 3 + 1];
    const z = points[i * 3 + 2];
    if (x < minX) minX = x;
    else if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    else if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    else if (z > maxZ) maxZ = z;
  }
  const size = clampSize([
    maxX - minX + 2 * padding,
    maxY - minY + 2 * padding,
    maxZ - minZ + 2 * padding,
  ]);
  return {
    center: [(minX + maxX) / 2, (minY + maxY) / 2, (minZ + maxZ) / 2],
    size,
    rotation: [0, 0, 0],
  };
}

export function fitSizeAndBottom(positions: Float32Array, psr: Psr, padding: number = 0.05): Psr {
  return fitBottom(positions, fitSize(positions, psr, padding));
}
