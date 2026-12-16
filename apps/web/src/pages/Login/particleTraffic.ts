import type { Point, Subject } from "./particleModels";
import { personPoints, pose, vehiclePoints } from "./trafficActors";
import type { Bounds, Pixel, ViewOrbit, XY } from "./particleMotion";
import {
  dimensions,
  focalLength,
  junctionZ,
  laneWidth,
  leftTurn,
  projectStreet,
  roadPoints,
  signalHeight,
  signalX,
  signalZ,
  streetCamera,
  turnSetback,
  type Approach,
  type RoadUser,
} from "./trafficGeometry";

type Track = {
  kind: RoadUser;
  direction: Approach;
  lane: number;
  departure: number;
  queue: number;
};
type Lamp = "red" | "amber" | "green";
export type Traffic = Track | { kind: "signal"; lamp: Lamp };

const colors = { 轿车: "#a4d5ff", 厢式货车: "#d2bff5", 骑行者: "#f8cd93", 行人: "#8be6cd" };
const lamps = { red: "#ff706b", amber: "#ffce75", green: "#70f5b6" };
const cycle = 30;
const northGreen = 14;
const headings: Record<Approach, XY> = {
  east: [1, 0],
  west: [-1, 0],
  north: [0, 1],
  south: [0, -1],
};

export function makeTraffic(count: number, random: () => number): Subject[] {
  const subjects: Subject[] = [];
  const base = { x: 0, y: 0, size: 1 };
  let remaining = count;
  const vehicleShare = { north: 0.125, south: 0.04, east: 0.08, west: 0.068 };
  function actor(kind: RoadUser, direction: Approach, lane: number, departure: number, queue = 0) {
    const share =
      kind === "行人"
        ? lane < 25
          ? 0.024
          : 0.012
        : kind === "骑行者"
          ? 0.028
          : vehicleShare[direction];
    const size = Math.round(count * share);
    const points =
      kind === "行人" || kind === "骑行者"
        ? personPoints(kind === "骑行者", size, random)
        : vehiclePoints(kind, size, random);
    remaining -= points.length;
    subjects.push({
      ...base,
      points,
      label: `${kind} ${String(subjects.length + 1).padStart(2, "0")}`,
      color: colors[kind],
      traffic: { kind, direction, lane, departure, queue },
    });
  }
  actor("轿车", "west", 30.25, 1.2);
  actor("轿车", "west", 30.25, 1.7, 6.2);
  actor("骑行者", "west", 34, 1.25);
  actor("轿车", "east", 23.25, 0.5);
  actor("轿车", "east", 26.75, 4.8);
  actor("轿车", "west", 33.5, 6.2, 6);
  actor("轿车", "north", laneWidth / 2, 0.45);
  actor("轿车", "north", 1.5 * laneWidth, 0.2);
  actor("厢式货车", "south", -laneWidth / 2, 0.6);
  actor("轿车", "south", -1.5 * laneWidth, 0);
  actor("轿车", "south", -laneWidth / 2, 3.35, 7);
  actor("轿车", "south", -1.5 * laneWidth, 6.2, 7);
  actor("行人", "west", 20.3, 0);
  actor("行人", "east", 36.5, 0);

  for (const [i, lamp] of (["red", "amber", "green"] as const).entries()) {
    const points: Point[] = [];
    for (const x of signalX) {
      for (let j = 0; j < 18; j++) {
        const a = j * 2.4,
          r = 0.2 * Math.sqrt(j / 18);
        points.push({
          x: x + (i - 1) * 0.61 + r * Math.cos(a),
          y: signalHeight - 0.39 + r * Math.sin(a),
          z: signalZ,
          light: 1,
        });
      }
    }
    remaining -= points.length;
    subjects.push({
      ...base,
      points,
      label: "信号灯",
      color: lamps[lamp],
      traffic: { kind: "signal", lamp },
    });
  }
  subjects.unshift({ ...base, label: "道路", points: roadPoints(remaining, random) });
  return subjects;
}

function travel(seconds: number, speed: number) {
  const u = seconds / 2;
  return speed * (seconds < 2 ? u ** 3 * (2 - u) : seconds - 1);
}

const stationary = { x: 0, z: 0, dx: 1, dz: 0, distance: 0 };

function position(track: Track, phase: number) {
  const { kind, direction, lane, queue, departure } = track;
  const [dx, dz] = headings[direction];
  if (kind === "行人") {
    const distance = 1.85 * (((phase + 8) % cycle) - 8 - northGreen / 2);
    return { x: dx * distance, z: lane, dx, dz, distance };
  }
  const t = (phase + cycle - (dz ? northGreen : 0) - departure) % cycle;
  const turning = dz !== 0 && lane === (dz * laneWidth) / 2;
  const speed = kind === "骑行者" ? 4.2 : 6.2;
  const wait = dz ? 12 - departure : 6;
  const distance =
    (t < 11.25 ? travel(t, turning ? 4.8 : speed) : -travel(Math.max(0, cycle - t - wait), speed)) -
    queue;
  const along = distance - 13;
  if (turning) return { ...leftTurn(dz, along + turnSetback), distance };
  return dz
    ? { x: lane, z: junctionZ + dz * along, dx, dz, distance }
    : { x: dx * (distance - 16.5), z: lane, dx, dz, distance };
}

export function projectTraffic(
  cloud: Pixel[],
  subjects: Subject[],
  time: number,
  extents: XY,
  orbit?: ViewOrbit,
  reuseStreet = false,
): Bounds[] {
  const camera = streetCamera(orbit);
  const phase = (time + 4.2) % cycle;
  const lamp: Lamp = phase < northGreen || phase >= 27 ? "red" : phase < 25 ? "green" : "amber";
  const focal = focalLength(extents[1]);
  const edge = Math.min(extents[0], 3.35);
  const corner = { targetX: 0, targetY: 0, depth: 0 };
  let cursor = 0;
  return subjects.map(({ points, traffic }) => {
    const start = cursor;
    if (!traffic && reuseStreet) {
      cursor += points.length;
      return { start, end: cursor, corners: [] };
    }
    const actor = traffic && traffic.kind !== "signal" ? traffic : null;
    const { x: cx, z: cz, dx, dz, distance } = actor ? position(actor, phase) : stationary;
    const [length, h, width] = actor ? dimensions[actor.kind] : [0, 0, 0];
    let opacity = actor
      ? Math.max(0, Math.min(1, (cz - 6) / 5, (79 - cz) / 28, (29 - Math.abs(cx)) / 6))
      : traffic?.kind === "signal" && traffic.lamp !== lamp
        ? 0.13
        : 1;

    function project(x: number, y: number, z: number, out: typeof corner) {
      projectStreet(camera, focal, cx + x * dx - z * dz, y, cz + x * dz + z * dx, out);
    }

    const corners: XY[] = [];
    if (actor && opacity) {
      const u = length / 2 + 0.08,
        v = width / 2 + 0.08;
      let overlap = -Infinity;
      for (const z of [-v, v]) {
        for (const [x, y] of [
          [-u, h + 0.1],
          [u, h + 0.1],
          [u, 0],
          [-u, 0],
        ]) {
          project(x, y, z, corner);
          const margin = Math.min(
            edge - Math.abs(corner.targetX),
            extents[1] - Math.abs(corner.targetY),
            -corner.depth - 5,
          );
          overlap = Math.max(overlap, margin);
          corners.push([corner.targetX, corner.targetY]);
        }
      }
      opacity = Math.min(opacity, Math.max(0, overlap * 1.4));
      if (!opacity) corners.length = 0;
    }

    const bones = actor && opacity ? pose(actor.kind, distance) : null;
    const vehicle = actor?.kind === "轿车" || actor?.kind === "厢式货车";
    const side = (camera.z - cz) * dx - (camera.x - cx) * dz;
    const flip = vehicle && side < 0 ? -1 : 1;
    const depth =
      (cx - camera.x) * camera.sin * camera.level +
      (cz - camera.z) * camera.cos * camera.level +
      (camera.y - h / 2) * camera.tilt;
    const exposure = Math.min(1, 27 / Math.max(1, depth)) * (vehicle ? 1 : 1.21);
    for (const point of points) {
      const pixel = cloud[cursor++];
      if (!opacity) {
        pixel.targetX = pixel.targetY = pixel.light = 0;
        continue;
      }
      const { x, y, z, bone } = point;
      if (bone !== undefined && bones) {
        const b = bones[bone];
        project(b.x + b.dx * x - b.sin * y, b.y + b.dy * x + b.cos * y, b.z + z * flip, pixel);
      } else {
        project(x, y, z * flip, pixel);
      }
      if (actor) {
        const beam = pixel.targetY * 64;
        const reflectance = vehicle ? 0.19 + 0.81 * Math.abs(2 * (beam - Math.floor(beam)) - 1) : 1;
        pixel.light = point.light * exposure * reflectance;
      } else {
        const fade = Math.min(
          1,
          (edge - Math.abs(pixel.targetX)) * 1.8,
          (extents[1] - Math.abs(pixel.targetY)) * 2,
        );
        pixel.light = fade > 0 ? point.light * fade : 0;
      }
    }
    const placement =
      actor && bones
        ? {
            kind: actor.kind,
            direction: actor.direction,
            x: cx,
            z: cz,
            dx,
            dz,
            distance,
            bones,
            depth,
          }
        : undefined;
    return { start, end: cursor, corners, opacity, placement };
  });
}
