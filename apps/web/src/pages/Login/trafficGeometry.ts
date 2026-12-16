import type { Point } from "./particleModels";

export type Vertex = [x: number, height: number, z: number];
type Sample = (u: number, v: number) => Vertex;

export class Drawing {
  private strokes: { end: number; light: number; sample: Sample; bone?: number }[] = [];
  bone?: number;
  private weight = 0;

  add(weight: number, light: number, sample: Sample) {
    this.weight += weight;
    this.strokes.push({ end: this.weight, light, sample, bone: this.bone });
  }

  line(light: number, ...path: Vertex[]) {
    for (let i = 1; i < path.length; i++) {
      const [x, y, z] = path[i - 1];
      const [dx, dy, dz] = path[i].map((n, k) => n - path[i - 1][k]);
      this.add(Math.hypot(dx, dy, dz), light, (u) => [x + dx * u, y + dy * u, z + dz * u]);
    }
  }

  points(count: number, random: () => number): Point[] {
    const points: Point[] = [];
    let index = 0;
    for (let i = 0; i < count; i++) {
      const d = ((i + 0.5) * this.weight) / count;
      while (this.strokes[index].end < d) index++;
      const start = this.strokes[index - 1]?.end ?? 0;
      const { end, sample, light, bone } = this.strokes[index];
      const [x, y, z] = sample((d - start) / (end - start), random());
      points.push({ x, y, z, light: light * (0.68 + 0.42 * random()), bone });
    }
    return points;
  }
}

export const laneWidth = 3.5;
export const junctionZ = 28.5;
export const signalX = [0.5, 1.5, 2.5].map((lane) => lane * laneWidth);
export const signalZ = 37.2;
export const signalHeight = 5.8;

export const turnSetback = 9;
export const turnRadius = turnSetback + laneWidth / 2;

export function leftTurn(dir: number, distance: number, offset = 0) {
  const r = turnRadius + offset;
  const length = (r * Math.PI) / 2;
  const lane = laneWidth / 2 + offset;
  if (distance <= 0) {
    return { x: dir * lane, z: junctionZ + dir * (distance - turnSetback), dx: 0, dz: dir };
  }
  if (distance >= length) {
    return {
      x: -dir * (turnSetback + distance - length),
      z: junctionZ + dir * lane,
      dx: -dir,
      dz: 0,
    };
  }
  const sin = Math.sin(distance / r);
  const cos = Math.cos(distance / r);
  return {
    x: dir * (r * cos - turnSetback),
    z: junctionZ + dir * (r * sin - turnSetback),
    dx: -dir * sin,
    dz: dir * cos,
  };
}

export const homeView = { azimuth: 0, elevation: Math.atan(0.416) };
const pivotX = 1.5 * laneWidth;
const pivotZ = 10.8 / Math.tan(homeView.elevation);
const radius = Math.hypot(10.8, pivotZ);

export interface StreetCamera {
  x: number;
  y: number;
  z: number;
  sin: number;
  cos: number;
  tilt: number;
  level: number;
}

export function streetCamera({ azimuth, elevation } = homeView): StreetCamera {
  const sin = Math.sin(azimuth),
    cos = Math.cos(azimuth);
  const tilt = Math.sin(elevation),
    level = Math.cos(elevation);
  return {
    x: pivotX - radius * level * sin,
    y: radius * tilt,
    z: pivotZ - radius * level * cos,
    sin,
    cos,
    tilt,
    level,
  };
}

export function focalLength(halfHeight: number) {
  return Math.min(6.55, halfHeight * 1.82);
}

export function projectStreet(
  camera: StreetCamera,
  focal: number,
  x: number,
  y: number,
  z: number,
  out: { targetX: number; targetY: number; depth: number },
) {
  const dx = x - camera.x,
    dz = z - camera.z;
  const distance = dx * camera.sin + dz * camera.cos;
  const rise = camera.y - y;
  const depth = distance * camera.level + rise * camera.tilt;
  const scale = focal / Math.max(1, depth);
  out.targetX = (dx * camera.cos - dz * camera.sin) * scale;
  out.targetY = (rise * camera.level - distance * camera.tilt) * scale;
  out.depth = -depth;
}

type Stripe = [x: number, z: number, width: number, length: number];
function roadStripes() {
  const stripes: Stripe[] = [
    [0, 18, 10.5, 0.24],
    [-10.5, 38.95, 10.5, 0.24],
  ];
  for (let x = -10.5; x <= 10.5; x += laneWidth) {
    stripes.push([x - 0.065, 8, 0.13, 10], [x - 0.065, 39, 0.13, 9]);
    for (let z = 48; z < 120; z += 6) stripes.push([x - 0.065, z, 0.13, 3]);
  }
  for (let i = -11; i <= 11; i++) {
    for (const z of [19, 35.8]) stripes.push([i * 0.93 - 0.22, z, 0.44, 2.35]);
  }
  for (const side of [-1, 1]) {
    for (let z = 22; z < 35; z += 0.95) stripes.push([side * 12.5 - 1.1, z, 2.2, 0.42]);
    for (const z of [junctionZ - laneWidth, junctionZ, junctionZ + laneWidth]) {
      stripes.push([side * 14, z - 0.065, side * 15, 0.13]);
    }
    stripes.push([side * 14, side > 0 ? junctionZ : 21.5, side * 0.25, 7]);
  }
  return stripes;
}

export const stripes = roadStripes();

export function roadPoints(count: number, random: () => number) {
  const road = new Drawing();
  for (const [x, z, w, d] of stripes) {
    const weight = Math.abs(w * d) / (z * z);
    road.add(weight, 0.47, (u, v) => [x + w * u, 0, z + d * v]);
  }
  return road.points(count, random);
}

export const dimensions = {
  轿车: [4.65, 1.52, 1.9],
  厢式货车: [5.3, 2.45, 2.12],
  骑行者: [1.92, 1.82, 0.75],
  行人: [1.08, 1.84, 0.64],
} as const;
export type RoadUser = keyof typeof dimensions;
export type Approach = "north" | "south" | "east" | "west";
