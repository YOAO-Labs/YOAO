import { dimensions, projectStreet, type StreetCamera, type Vertex } from "./trafficGeometry";
import type { Placement } from "./trafficActors";
import type { ScanTile } from "./trafficRaster";

export type Car = "轿车" | "厢式货车";
type Section = [x: number, halfWidth: number, belt: number, rail: number, crown: number];

export const vehicleProfiles: Record<Car, Section[]> = {
  轿车: [
    [-2.325, 0.52, 0.72, 0.43, 0.84],
    [-2.29, 0.68, 0.82, 0.54, 0.95],
    [-2.2, 0.805, 0.9, 0.67, 1.01],
    [-2.04, 0.89, 0.944, 0.705, 1.025],
    [-1.84, 0.926, 0.97, 0.698, 1.06],
    [-1.62, 0.95, 0.973, 0.68, 1.145],
    [-1.38, 0.95, 0.966, 0.66, 1.28],
    [-1.12, 0.94, 0.952, 0.654, 1.394],
    [-0.84, 0.928, 0.937, 0.653, 1.47],
    [-0.57, 0.92, 0.924, 0.65, 1.503],
    [-0.31, 0.917, 0.91, 0.649, 1.512],
    [-0.22, 0.917, 0.907, 0.648, 1.511],
    [0.03, 0.918, 0.898, 0.644, 1.489],
    [0.23, 0.922, 0.894, 0.642, 1.443],
    [0.48, 0.925, 0.884, 0.658, 1.33],
    [0.78, 0.935, 0.872, 0.692, 1.145],
    [1.11, 0.947, 0.86, 0.73, 0.962],
    [1.32, 0.95, 0.85, 0.735, 0.918],
    [1.56, 0.947, 0.83, 0.72, 0.887],
    [1.84, 0.925, 0.794, 0.69, 0.84],
    [2.02, 0.888, 0.741, 0.66, 0.79],
    [2.16, 0.814, 0.67, 0.61, 0.73],
    [2.26, 0.695, 0.595, 0.52, 0.675],
    [2.31, 0.55, 0.55, 0.38, 0.63],
    [2.325, 0.33, 0.51, 0.24, 0.58],
  ],
  厢式货车: [
    [-2.65, 0.68, 1.12, 0.55, 1.84],
    [-2.58, 0.9, 1.18, 0.75, 2.15],
    [-2.44, 1, 1.19, 0.83, 2.32],
    [-2.22, 1.035, 1.2, 0.87, 2.387],
    [-1.76, 1.055, 1.2, 0.88, 2.42],
    [-0.52, 1.058, 1.19, 0.876, 2.44],
    [0.3, 1.06, 1.185, 0.86, 2.42],
    [0.54, 1.057, 1.18, 0.85, 2.405],
    [0.88, 1.056, 1.16, 0.84, 2.355],
    [1.17, 1.05, 1.15, 0.83, 2.25],
    [1.36, 1.046, 1.14, 0.82, 2.095],
    [1.69, 1.04, 1.125, 0.836, 1.64],
    [1.99, 1.026, 1.11, 0.86, 1.25],
    [2.3, 0.999, 1.03, 0.81, 1.147],
    [2.49, 0.915, 0.955, 0.74, 1.065],
    [2.61, 0.78, 0.82, 0.61, 0.955],
    [2.65, 0.54, 0.76, 0.44, 0.88],
  ],
};

export const wheelRadius = 0.345;
const bluePaint = 0x86a8be;
const glass = 0x243b4a;
const rubber = 0x131a22;
const rim = 0x7893a2;
const rearLight = 0xff6252;
const headlight = 0xe1f7ff;

type Triangle = { a: number; b: number; c: number; ink: number; area: number };

function buildBody(kind: Car) {
  const van = kind === "厢式货车";
  const profile = vehicleProfiles[kind];
  const [length, , width] = dimensions[kind];
  const axle = length * 0.31;
  const vertices: Vertex[] = [];
  const faces: Triangle[] = [];
  const paint = van ? 0x9a94ab : bluePaint;
  const highlight = van ? 0xc2bfd1 : 0xc6d8df;
  function point(x: number, y: number, z: number) {
    return vertices.push([x, y, z]) - 1;
  }
  function triangle(a: number, b: number, c: number, ink: number) {
    const [x, y, z] = vertices[a];
    const [bx, by, bz] = vertices[b],
      [cx, cy, cz] = vertices[c];
    const u = bx - x,
      v = by - y,
      w = bz - z,
      p = cx - x,
      q = cy - y,
      r = cz - z;
    const area = Math.hypot(v * r - w * q, w * p - u * r, u * q - v * p);
    if (area > 0) faces.push({ a, b, c, ink, area });
  }
  function panel(a: number, b: number, c: number, d: number, ink: number) {
    triangle(a, b, c, ink);
    triangle(a, c, d, ink);
  }
  let previous: number[] = [];
  for (let i = 0; i < profile.length; i++) {
    const [x, w, belt, rail, roof] = profile[i];
    const dx = Math.abs(x) - axle;
    const arch = Math.abs(dx) < 0.42 ? wheelRadius + Math.sqrt(0.42 ** 2 - dx ** 2) : 0;
    const low = Math.max(arch, 0.155 + 0.23 * Math.max(0, Math.abs(x) - axle - 0.24));
    const eave = roof - Math.min(0.095, (roof - belt) * 0.38);
    const shoulder = belt - Math.min(0.09, (belt - low) * 0.43);
    const ring: number[] = [];
    for (const side of [-1, 1]) {
      ring.push(
        point(x, low, side * (w - 0.061)),
        point(x, low + 0.082, side * (w - 0.023)),
        point(x, shoulder, side * w),
        point(x, belt, side * (w - 0.042)),
        point(x, eave, side * rail),
        point(x, roof - 0.019, side * rail * 0.75),
      );
    }
    ring.push(point(x, roof, 0));
    if (i > 0) {
      const mid = (profile[i - 1][0] + x) * 0.5;
      const windshield = van
        ? mid > 1.17 && mid < 1.99
        : (mid > 0.23 && mid < 1.11) || (mid > -1.84 && mid < -0.84);
      const window = van ? mid > 0.54 && mid < 1.99 : mid > -1.62 && mid < 1.11;
      const pillar = !van && mid > -0.31 && mid < -0.22;
      const top = windshield ? glass : highlight;
      const sill = Math.abs(mid) > axle + 0.44 ? 0x405465 : 0x526b7a;
      for (const base of [0, 6]) {
        const inks = [
          sill,
          paint,
          highlight,
          window ? (pillar ? rubber : glass) : paint,
          windshield ? paint : highlight,
        ];
        for (let j = base; j < base + 5; j++) {
          panel(previous[j], ring[j], ring[j + 1], previous[j + 1], inks[j - base]);
        }
        panel(previous[base + 5], ring[base + 5], ring[12], previous[12], top);
      }
      panel(previous[0], ring[0], ring[6], previous[6], rubber);
    }
    if (i === 0 || i === profile.length - 1) {
      for (let j = 0; j < 5; j++)
        panel(ring[j], ring[j + 6], ring[j + 7], ring[j + 1], j === 0 ? rubber : paint);
      triangle(ring[5], ring[11], ring[12], highlight);
    }
    previous = ring;
  }
  for (const side of [-1, 1]) {
    for (const cx of [-axle, axle]) {
      const z = side * (width * 0.5 - 0.025);
      const hub = point(cx, wheelRadius, z);
      const rings = [0.24, 0.262, wheelRadius, 0.396].map((r) =>
        Array.from({ length: 24 }, (_, j) =>
          point(
            cx + r * Math.cos((j * Math.PI) / 12),
            wheelRadius + r * Math.sin((j * Math.PI) / 12),
            z,
          ),
        ),
      );
      for (let i = 0; i < 24; i++) {
        const next = (i + 1) % 24;
        triangle(hub, rings[0][i], rings[0][next], 0x26323c);
        for (let k = 0; k < (i < 12 ? 3 : 2); k++) {
          const inner = rings[k],
            outer = rings[k + 1];
          panel(inner[i], inner[next], outer[next], outer[i], k === 0 ? rim : rubber);
        }
      }
    }
    const nose = length / 2;
    const lamp = (x: number, z: number, h: number, span: number, ink: number) => {
      panel(
        point(x, h, 0.25 * side),
        point(x, h + 0.073, 0.25 * side),
        point(x - span, h + 0.167, z * side),
        point(x - span, h + 0.087, z * side),
        ink,
      );
    };
    lamp(nose + 0.008, width * 0.455, van ? 0.72 : 0.515, van ? 0.23 : 0.36, headlight);
    lamp(-nose - 0.014, width * 0.46, van ? 0.91 : 0.704, van ? -0.17 : -0.227, rearLight);
  }
  const tail = -length / 2 - 0.015;
  function trim(lo: number, hi: number, w: number, ink: number) {
    panel(point(tail, lo, -w), point(tail, lo, w), point(tail, hi, w), point(tail, hi, -w), ink);
  }
  trim(0.37, 0.505, 0.235, 0xb1c1c9);
  trim(0.26, 0.33, 0.52, rubber);
  if (!van) trim(0.74, 0.776, 0.29, rearLight);
  return { vertices, faces };
}

const bodies = { 轿车: buildBody("轿车"), 厢式货车: buildBody("厢式货车") };

export class VehicleScanner {
  private readonly projected = Array.from(
    { length: Math.max(bodies.轿车.vertices.length, bodies.厢式货车.vertices.length) },
    () => ({ targetX: 0, targetY: 0, depth: 0 }),
  );

  draw(
    tile: ScanTile,
    kind: Car,
    placement: Placement,
    camera: StreetCamera,
    focal: number,
    cx: number,
    cy: number,
  ) {
    const { x, z, dx, dz } = placement;
    const { vertices, faces } = bodies[kind];
    for (let i = 0; i < vertices.length; i++) {
      const [u, h, v] = vertices[i];
      const p = this.projected[i];
      projectStreet(camera, focal, x + u * dx - v * dz, h, z + u * dz + v * dx, p);
      p.targetX += cx;
      p.targetY += cy;
    }
    tile.beginSurface();
    for (const { a, b, c, area, ink } of faces) {
      const color = placement.direction === "east" && ink === bluePaint ? 0xb29d8d : ink;
      tile.surface(
        this.projected[a],
        this.projected[b],
        this.projected[c],
        area * focal * focal,
        color,
      );
    }
    tile.scan(placement.distance);
  }
}
